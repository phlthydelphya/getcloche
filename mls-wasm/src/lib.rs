//! Latch MLS client: OpenMLS (RFC 9420) compiled to WASM.
//!
//! One `LatchClient` per browser tab. The signaling server (meet-signal) is the
//! MLS Delivery Service: it stores key packages and totally-orders commits.
//! The media key for insertable-streams encryption is an MLS exporter secret
//! that rotates every epoch.

use std::collections::{HashMap, HashSet};

use openmls::prelude::{tls_codec::*, *};
use openmls_basic_credential::SignatureKeyPair;
use openmls::prelude::tls_codec::Serialize as TlsSerialize;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::Serialize;
use wasm_bindgen::prelude::*;

const CIPHERSUITE: Ciphersuite = Ciphersuite::MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519;
const MEDIA_LABEL: &str = "latch-media-v1";
const GUEST_KEY_PACKAGE_REJECTION_PREFIX: &str = "guest key package rejected:";

/// `latch_host` GroupContext extension type (spec 1.9). Unassigned in the MLS
/// IANA registry; carries the current host's signature key + client id.
const LATCH_HOST_EXTENSION_TYPE: u16 = 0xFF01;

/// `latch_media_profile` GroupContext extension type (media v2 contract,
/// "Authenticated v2 selection"). Private-use, not an IANA registration. Its
/// entire body is `02 01` (frame version 2, frame suite 1).
const LATCH_MEDIA_EXTENSION_TYPE: u16 = 0xFF02;
const MEDIA_PROFILE_BODY: [u8; 2] = [0x02, 0x01];
/// The only frame suite today (AES-GCM-128, 12-byte nonce, 16-byte tag).
const FRAME_SUITE: u8 = 0x01;
const SENDER_ROOT_LABEL: &str = "latch-media-sender-v2";

/// Explicit leaf-node capabilities advertised by every Latch client: the
/// default protocol version, ciphersuite, and credential type, plus the
/// `latch_host` extension type so this client can be selected as host and so
/// `required_capabilities` listing 0xFF01 doesn't reject it (spec 5.1).
fn latch_capabilities() -> Capabilities {
    Capabilities::new(
        Some(&[ProtocolVersion::Mls10]),
        Some(&[CIPHERSUITE]),
        Some(&[
            ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE),
            ExtensionType::Unknown(LATCH_MEDIA_EXTENSION_TYPE),
        ]),
        None,
        Some(&[CredentialType::Basic]),
    )
}

/// `LP(x) = uint16be(byteLength(x)) || x` (spec 1.2).
fn lp(x: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(2 + x.len());
    out.extend_from_slice(&(x.len() as u16).to_be_bytes());
    out.extend_from_slice(x);
    out
}

/// `latch_host := 0x01 || LP(signature_public_key) || LP(clientId)` (spec 1.10).
fn encode_latch_host(signature_key: &[u8], client_id: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(1 + 2 + signature_key.len() + 2 + client_id.len());
    out.push(0x01);
    out.extend_from_slice(&lp(signature_key));
    out.extend_from_slice(&lp(client_id));
    out
}

/// Inverse of `encode_latch_host`.
fn decode_latch_host(body: &[u8]) -> Result<(Vec<u8>, Vec<u8>), JsError> {
    if body.first() != Some(&0x01) {
        return Err(js_err("latch_host: unsupported version byte"));
    }
    let rest = &body[1..];
    if rest.len() < 2 {
        return Err(js_err("latch_host: truncated"));
    }
    let key_len = u16::from_be_bytes([rest[0], rest[1]]) as usize;
    let rest = &rest[2..];
    if rest.len() < key_len {
        return Err(js_err("latch_host: truncated signature key"));
    }
    let (signature_key, rest) = rest.split_at(key_len);
    if rest.len() < 2 {
        return Err(js_err("latch_host: truncated"));
    }
    let id_len = u16::from_be_bytes([rest[0], rest[1]]) as usize;
    let rest = &rest[2..];
    if rest.len() < id_len {
        return Err(js_err("latch_host: truncated clientId"));
    }
    let (client_id, _) = rest.split_at(id_len);
    Ok((signature_key.to_vec(), client_id.to_vec()))
}

/// The full GroupContext extension set every S1b group must carry:
/// `latch_host` plus a `RequiredCapabilities` re-listing `0xFF01`, so the
/// proposal validates on its own (5.2/5.4 — GCE proposals are tested against
/// what they themselves carry, not the group's stored value).
fn latch_host_extensions(signature_key: &[u8], client_id: &[u8]) -> Result<Extensions<GroupContext>, JsError> {
    let latch_host = Extension::Unknown(
        LATCH_HOST_EXTENSION_TYPE,
        UnknownExtension(encode_latch_host(signature_key, client_id)),
    );
    let media_profile = Extension::Unknown(
        LATCH_MEDIA_EXTENSION_TYPE,
        UnknownExtension(MEDIA_PROFILE_BODY.to_vec()),
    );
    let required_capabilities = Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(
        &[
            ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE),
            ExtensionType::Unknown(LATCH_MEDIA_EXTENSION_TYPE),
        ],
        &[],
        &[],
    ));
    Extensions::from_vec(vec![latch_host, media_profile, required_capabilities]).map_err(js_err)
}

/// Replace `latch_host` in an existing extension set, keeping every other
/// extension untouched (5.4's derive-not-hardcode rule). Asserts `0xFF01`
/// stays in `required_capabilities` so a misconfigured group fails loudly
/// here rather than with OpenMLS's `ExtensionNotInRequiredCapabilities`.
fn with_latch_host(
    current: &Extensions<GroupContext>,
    signature_key: &[u8],
    client_id: &[u8],
) -> Result<Extensions<GroupContext>, JsError> {
    let latch_host = Extension::Unknown(
        LATCH_HOST_EXTENSION_TYPE,
        UnknownExtension(encode_latch_host(signature_key, client_id)),
    );
    let mut extensions: Vec<Extension> = current
        .iter()
        .filter(|e| e.extension_type() != ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE))
        .cloned()
        .collect();
    extensions.push(latch_host);
    let next = Extensions::from_vec(extensions).map_err(js_err)?;
    let advertises_0xff01 = next
        .required_capabilities()
        .map(|rc| rc.extension_types().contains(&ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE)))
        .unwrap_or(false);
    if !advertises_0xff01 {
        return Err(js_err("group's required_capabilities no longer lists 0xFF01"));
    }
    Ok(next)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatchHostInfo {
    #[serde(with = "serde_bytes")]
    pub signature_key: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub client_id: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupExtensionsResult {
    pub latch_host: LatchHostInfo,
}

fn js_err<E: std::fmt::Display>(e: E) -> JsError {
    JsError::new(&e.to_string())
}

/// The sender-root exporter context (contract 1):
/// `C = "LMC2" || u16(suite) || u64(E) || u32(L) || u16(len(G)) || G || context_hash`,
/// exactly `52 + len(G)` bytes. An empty group id or one over 65535 bytes is
/// refused, never truncated.
fn sender_exporter_context(
    suite: u16,
    epoch: u64,
    leaf: u32,
    group_id: &[u8],
    context_hash: &[u8],
) -> Result<Vec<u8>, String> {
    if group_id.is_empty() || group_id.len() > u16::MAX as usize {
        return Err("group_id must be 1..=65535 bytes to form the media exporter context".to_string());
    }
    if context_hash.len() != 32 {
        return Err("context hash must be 32 bytes".to_string());
    }
    let mut c = Vec::with_capacity(52 + group_id.len());
    c.extend_from_slice(b"LMC2");
    c.extend_from_slice(&suite.to_be_bytes());
    c.extend_from_slice(&epoch.to_be_bytes());
    c.extend_from_slice(&leaf.to_be_bytes());
    c.extend_from_slice(&(group_id.len() as u16).to_be_bytes());
    c.extend_from_slice(group_id);
    c.extend_from_slice(context_hash);
    Ok(c)
}

/// `K = HKDF-SHA256(IKM = R, salt = 32 zero bytes, info = "LMW2" || u32(serial) || u8(frame_suite), 16)`
/// (contract 1 as amended by F2 3.8). The frame suite binds here so one sender
/// root serves every suite and serial.
fn worker_key(crypto: &impl OpenMlsCrypto, root: &[u8], serial: u32, frame_suite: u8) -> Result<Vec<u8>, String> {
    let mut info = Vec::with_capacity(9);
    info.extend_from_slice(b"LMW2");
    info.extend_from_slice(&serial.to_be_bytes());
    info.push(frame_suite);
    let prk = crypto
        .hkdf_extract(HashType::Sha2_256, &[0u8; 32], root)
        .map_err(|e| format!("media key derivation failed: {e:?}"))?;
    let key = crypto
        .hkdf_expand(HashType::Sha2_256, prk.as_slice(), &info, 16)
        .map_err(|e| format!("media key derivation failed: {e:?}"))?;
    Ok(key.as_slice().to_vec())
}

/// The media v2 profile every Latch GroupContext must carry (contract 1,
/// "Authenticated v2 selection"): exactly one 0xFF02 extension whose entire
/// body is `02 01`, and a RequiredCapabilities that lists 0xFF02. Takes an
/// iterator (not `Extensions`) so a duplicate, which OpenMLS's own container
/// cannot hold, is still refused here.
fn validate_media_profile<'a>(extensions: impl Iterator<Item = &'a Extension>) -> Result<(), String> {
    let mut bodies: Vec<&[u8]> = Vec::new();
    let mut lists_media_in_required = false;
    for extension in extensions {
        match extension {
            Extension::Unknown(LATCH_MEDIA_EXTENSION_TYPE, body) => bodies.push(body.0.as_slice()),
            Extension::RequiredCapabilities(required) => {
                if required
                    .extension_types()
                    .contains(&ExtensionType::Unknown(LATCH_MEDIA_EXTENSION_TYPE))
                {
                    lists_media_in_required = true;
                }
            }
            _ => {}
        }
    }
    match bodies.as_slice() {
        [] => return Err("group has no latch_media_profile (0xFF02): media v2 is not enabled".to_string()),
        [body] if *body == MEDIA_PROFILE_BODY.as_slice() => {}
        [_] => return Err("latch_media_profile (0xFF02) body is not 02 01".to_string()),
        _ => return Err("latch_media_profile (0xFF02) appears more than once".to_string()),
    }
    if !lists_media_in_required {
        return Err("required_capabilities does not list latch_media_profile (0xFF02)".to_string());
    }
    Ok(())
}

/// A staged commit must leave the media profile valid, and may not start from a
/// group that never had it: a pre-v2 group is never silently upgraded (create a
/// new v2 meeting instead).
fn check_staged_media_profile(current: &MlsGroup, staged: &StagedCommit) -> Result<(), String> {
    validate_media_profile(current.extensions().iter())
        .map_err(|e| format!("refusing commit on a group without media v2 (never upgraded in place): {e}"))?;
    validate_media_profile(staged.group_context().extensions().iter())
        .map_err(|e| format!("refusing commit that leaves media v2 invalid: {e}"))
}

#[derive(Debug)]
enum AddMemberError {
    Guest(String),
    Fatal(String),
}

impl AddMemberError {
    fn guest(error: impl std::fmt::Display) -> Self {
        Self::Guest(error.to_string())
    }

    fn fatal(error: impl std::fmt::Display) -> Self {
        Self::Fatal(error.to_string())
    }

    fn into_js(self) -> JsError {
        match self {
            Self::Guest(message) => JsError::new(&format!("{GUEST_KEY_PACKAGE_REJECTION_PREFIX} {message}")),
            Self::Fatal(message) => JsError::new(&message),
        }
    }
}

fn guest_controls_add_build_error(error: &CreateCommitError) -> bool {
    matches!(
        error,
        CreateCommitError::ProposalValidationError(
            ProposalValidationError::DuplicateSignatureKey
                | ProposalValidationError::DuplicateEncryptionKey
                | ProposalValidationError::DuplicateInitKey
                | ProposalValidationError::InitEncryptionKeyCollision
                | ProposalValidationError::InsufficientCapabilities
                | ProposalValidationError::InvalidAddProposalCiphersuiteOrVersion
                | ProposalValidationError::LeafNodeValidation(_)
        )
    )
}

/// HPKE `info` for the R3-H1 trial encryption. Latch-specific, so the
/// throwaway ciphertext can't be mistaken for any MLS-labelled one.
const HPKE_TRIAL_INFO: &[u8] = b"latch add-member hpke trial v1";

/// Encrypt a dummy message to `public_key` with the group's HPKE suite and
/// discard it. A key no real encryption can use fails here, and that failure
/// is the guest's: the key came from their package.
fn trial_hpke_seal(
    provider: &OpenMlsRustCrypto,
    public_key: &[u8],
    what: &str,
) -> Result<(), AddMemberError> {
    let unusable = || AddMemberError::guest(format!("{what} is not a usable HPKE public key"));
    provider
        .crypto()
        .hpke_seal(CIPHERSUITE.hpke_config(), public_key, HPKE_TRIAL_INFO, &[], &[0u8; 32])
        .map_err(|_| unusable())?;
    if CIPHERSUITE.hpke_kem_algorithm() == HpkeKemType::XWingKemDraft6 {
        trial_xwing_halves(provider, public_key).map_err(|_| unusable())?;
    }
    Ok(())
}

/// X-Wing (draft-06) encapsulation key: ML-KEM-768 key (1184 bytes) then the
/// X25519 key (32 bytes); see x-wing 0.1.0 `src/lib.rs:57,156`. The ML-KEM
/// key is its 1152-byte encoded `t` vector followed by the 32-byte matrix
/// seed `rho` (FIPS 203, K-PKE.KeyGen: ek = ByteEncode12(t) || rho, k = 3).
const XWING_MLKEM_KEY_LEN: usize = 1184;
const MLKEM768_T_LEN: usize = 1152;

/// PQ-01 / R3-H1 under X-Wing. Neither half is checked by X-Wing itself, so a
/// whole-key trial seal succeeds even for an all-zero key. Re-run the R3-H1
/// trial on the X25519 half alone with DHKEM(X25519), which refuses a zero or
/// low-order point (all-zero DH output), and refuse an all-zero ML-KEM `t`,
/// which would let anyone read what is encapsulated to the key.
fn trial_xwing_halves(provider: &OpenMlsRustCrypto, public_key: &[u8]) -> Result<(), ()> {
    if public_key.len() != XWING_MLKEM_KEY_LEN + 32 {
        return Err(());
    }
    let (mlkem, x25519) = public_key.split_at(XWING_MLKEM_KEY_LEN);
    if mlkem[..MLKEM768_T_LEN].iter().all(|b| *b == 0) {
        return Err(());
    }
    let classical = HpkeConfig(HpkeKemType::DhKem25519, HpkeKdfType::HkdfSha256, HpkeAeadType::AesGcm128);
    provider
        .crypto()
        .hpke_seal(classical, x25519, HPKE_TRIAL_INFO, &[], &[0u8; 32])
        .map(|_| ())
        .map_err(|_| ())
}

/// Raw bytes of a leaf `EncryptionKey`. OpenMLS 0.9 keeps its accessor
/// crate-private, so read them back through the key's own TLS encoding
/// (an `opaque<V>` around the public key).
fn hpke_public_key_bytes(key: &impl TlsSerialize) -> Result<Vec<u8>, AddMemberError> {
    let encoded = key.tls_serialize_detached().map_err(AddMemberError::fatal)?;
    let raw = VLBytes::tls_deserialize_exact(encoded).map_err(AddMemberError::fatal)?;
    Ok(raw.as_slice().to_vec())
}

fn to_js<T: Serialize>(v: &T) -> Result<JsValue, JsError> {
    serde_wasm_bindgen::to_value(v).map_err(js_err)
}

#[derive(Serialize)]
pub struct CommitBundle {
    #[serde(with = "serde_bytes")]
    pub commit: Vec<u8>,
    /// Empty when the commit produced no Welcome (e.g. removal-only).
    #[serde(with = "serde_bytes")]
    pub welcome: Vec<u8>,
}

#[derive(Serialize)]
pub struct ProcessedResult {
    /// "app" | "commit" | "proposal"
    pub kind: String,
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
    pub epoch: u64,
    pub self_removed: bool,
    /// True when a commit removed any member; receivers wipe old media keys on this.
    pub removed: bool,
    /// The message's actual sender, resolved from `ProcessedMessage::sender()`
    /// against the pre-merge tree (5.5). Every S1b authority rule (host-only
    /// Add/Remove, `latch_host` handoff) is a JS-side comparison against this
    /// field, not a decision made here — mls-wasm reports what it can prove
    /// and asserts nothing about who is "allowed" to have sent it.
    pub sender: SenderInfo,
    /// The commit's resolved proposal queue (5.6), `None` for non-commit
    /// messages. Built from `StagedCommit`'s post-resolution accessors so a
    /// proposal relayed by reference is reported the same as an inline one.
    pub proposals: Option<ProposalsInfo>,
    /// The relayed proposal's own type — "add" | "update" | "remove" |
    /// "selfRemove" | "groupContextExtensions" | "psk" | "other" — when
    /// `kind == "proposal"`, `None` otherwise. A Latch client stores no
    /// relayed proposal at all (5.10, 1.12/R7): this is the only record of
    /// what the discarded proposal was, so JS can surface it as a room event
    /// (e.g. "someone tried to add a guest without the host") without ever
    /// writing it into the group's pending-proposal store. An external join
    /// proposal reports here as "add" — OpenMLS represents it internally as
    /// an Add proposal from a `NewMemberProposal` sender (`sender.kind`
    /// already carries that distinction; see `external_proposals.rs:28`,
    /// "External Add proposal") — so the two fields together, not a separate
    /// label, are what identify it as an external join.
    pub proposal_kind: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SenderInfo {
    /// "member" | "external" | "newMemberProposal" | "newMemberCommit" —
    /// the actual `Sender` variant OpenMLS returned, reported as-is. Only
    /// "member" resolves to a leaf; the other three carry no leaf index to
    /// resolve, so `leafIndex`/`identity`/`signatureKey` stay `None` rather
    /// than being guessed (spec 5.5, R4).
    pub kind: String,
    pub leaf_index: Option<u32>,
    #[serde(with = "serde_bytes")]
    pub identity: Option<Vec<u8>>,
    #[serde(with = "serde_bytes")]
    pub signature_key: Option<Vec<u8>>,
}

/// A chat frame opened by `open_app_message` (UX-04): the plaintext and the
/// MLS-proven sender, resolved against the current tree (which is the tree
/// the message was sealed under, since only current-epoch messages open).
#[derive(Serialize)]
pub struct OpenedAppMessage {
    #[serde(with = "serde_bytes")]
    pub data: Vec<u8>,
    pub sender: SenderInfo,
}

/// Resolve a `Sender` against `group`'s current tree. Must be called before
/// any merge when `sender` came from a not-yet-merged `ProcessedMessage`
/// (spec 5.5: "resolved against the pre-merge tree").
fn resolve_sender(group: &MlsGroup, sender: &Sender) -> SenderInfo {
    match sender {
        Sender::Member(leaf_index) => {
            let idx = leaf_index.u32();
            match group.members().find(|m| m.index.u32() == idx) {
                Some(m) => SenderInfo {
                    kind: "member".into(),
                    leaf_index: Some(idx),
                    identity: Some(m.credential.serialized_content().to_vec()),
                    signature_key: Some(m.signature_key.clone()),
                },
                // The Sender names a leaf index, but that index isn't a
                // resolvable member of the tree in hand. Report the index we
                // were given; do not fabricate an identity or key for it.
                None => SenderInfo { kind: "member".into(), leaf_index: Some(idx), identity: None, signature_key: None },
            }
        }
        Sender::External(_) => SenderInfo { kind: "external".into(), leaf_index: None, identity: None, signature_key: None },
        Sender::NewMemberProposal => SenderInfo { kind: "newMemberProposal".into(), leaf_index: None, identity: None, signature_key: None },
        Sender::NewMemberCommit => SenderInfo { kind: "newMemberCommit".into(), leaf_index: None, identity: None, signature_key: None },
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddedMember {
    #[serde(with = "serde_bytes")]
    pub identity: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub signature_key: Vec<u8>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdatedMember {
    /// An Update proposal replaces the *sender's own* leaf (`UpdateProposal`
    /// carries no separate target field) — so the sender resolved here, not
    /// an assumption, is who is being updated.
    pub sender: SenderInfo,
    #[serde(with = "serde_bytes")]
    pub identity: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub signature_key: Vec<u8>,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProposalsInfo {
    pub add: Vec<AddedMember>,
    pub update: Vec<UpdatedMember>,
    /// Leaf indices from each `RemoveProposal::removed()` (spec's `removedLeaves[]`).
    pub remove: Vec<u32>,
    /// Leaf indices of members who actually self-removed: a `SelfRemove`
    /// proposal carries no fields, so the leaf comes only from that
    /// proposal's own resolved sender, and only when it resolves to Member.
    pub self_remove: Vec<u32>,
    /// The proposed `latch_host` value, decoded from a `GroupContextExtensions`
    /// proposal's own carried extension set when one is present in the queue.
    pub group_context_extensions: Option<LatchHostInfo>,
    /// How many `GroupContextExtensions` proposals the commit carries, whatever
    /// they contain. Receivers gate on this, not on the field above: a GCE
    /// proposal that *strips* `latch_host` decodes to nothing, so the decoded
    /// value alone cannot see the commit that leaves a room with no host (3.6).
    pub group_context_extensions_count: u32,
    pub psk: u32,
    /// Count of any resolved proposal not otherwise categorized above
    /// (ReInit, ExternalInit, Custom, or a SelfRemove with a non-Member
    /// sender) — never silently dropped from the accounting.
    pub other: u32,
}

/// Build the resolved proposal breakdown for a staged commit (spec 5.6).
/// Reads `StagedCommit::queued_proposals()`, the post-resolution queue, so a
/// proposal referenced rather than inlined is included identically.
fn resolve_proposals(group: &MlsGroup, staged: &StagedCommit) -> Result<ProposalsInfo, JsError> {
    let mut info = ProposalsInfo::default();
    for queued in staged.queued_proposals() {
        match queued.proposal() {
            Proposal::Add(add) => {
                let leaf = add.key_package().leaf_node();
                info.add.push(AddedMember {
                    identity: leaf.credential().serialized_content().to_vec(),
                    signature_key: leaf.signature_key().as_slice().to_vec(),
                });
            }
            Proposal::Update(update) => {
                let leaf = update.leaf_node();
                info.update.push(UpdatedMember {
                    sender: resolve_sender(group, queued.sender()),
                    identity: leaf.credential().serialized_content().to_vec(),
                    signature_key: leaf.signature_key().as_slice().to_vec(),
                });
            }
            Proposal::Remove(remove) => info.remove.push(remove.removed().u32()),
            Proposal::SelfRemove => match queued.sender() {
                Sender::Member(leaf_index) => info.self_remove.push(leaf_index.u32()),
                _ => info.other += 1,
            },
            Proposal::GroupContextExtensions(gce) => {
                info.group_context_extensions_count += 1;
                if let Some(unknown) = gce.extensions().unknown(LATCH_HOST_EXTENSION_TYPE) {
                    let (signature_key, client_id) = decode_latch_host(&unknown.0)?;
                    info.group_context_extensions = Some(LatchHostInfo { signature_key, client_id });
                }
            }
            Proposal::PreSharedKey(_) => info.psk += 1,
            _ => info.other += 1,
        }
    }
    Ok(info)
}

/// Classify a single relayed `Proposal` by type, in the same vocabulary as
/// `ProposalsInfo`'s fields (spec 1.12: "surfaced locally as a room event:
/// Add, Update, GroupContextExtensions, PSK, external-join, Remove, and
/// SelfRemove alike"). Used only for the standalone-proposal arms of
/// `process_message` (5.10) — a proposal that is part of a commit is counted
/// by `resolve_proposals` instead, not classified one at a time by this.
fn proposal_kind_str(proposal: &Proposal) -> &'static str {
    match proposal {
        Proposal::Add(_) => "add",
        Proposal::Update(_) => "update",
        Proposal::Remove(_) => "remove",
        Proposal::SelfRemove => "selfRemove",
        Proposal::GroupContextExtensions(_) => "groupContextExtensions",
        Proposal::PreSharedKey(_) => "psk",
        _ => "other",
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberInfo {
    pub index: u32,
    #[serde(with = "serde_bytes")]
    pub identity: Vec<u8>,
    #[serde(with = "serde_bytes")]
    pub signature_key: Vec<u8>,
}

/// `allocate_sender_key` result (F2 3.2): the serial this client just issued
/// and the 16-byte AES key for it at the committed epoch.
#[derive(Serialize)]
pub struct SenderKeyAllocation {
    pub serial: u32,
    #[serde(with = "serde_bytes")]
    pub key: Vec<u8>,
}

/// A 32-byte sender root for one non-self leaf.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeafRoot {
    pub leaf: u32,
    #[serde(with = "serde_bytes")]
    pub root: Vec<u8>,
}

/// Media epoch descriptor (contract 1, F2 3.1): one coherent snapshot of the
/// committed epoch. Roots are returned for every leaf EXCEPT self; the self
/// root is computed inside WASM and never serialized.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaEpochDescriptor {
    pub epoch: u64,
    #[serde(with = "serde_bytes")]
    pub context_hash: Vec<u8>,
    pub self_leaf: u32,
    pub roster: Vec<u32>,
    pub roots: Vec<LeafRoot>,
}

#[wasm_bindgen]
pub struct LatchClient {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
    groups: HashMap<Vec<u8>, MlsGroup>,
    /// A commit staged by `process_message` but not yet merged (5.7), keyed
    /// by group id. `process_message` never merges a remote commit itself —
    /// it stages it here and reports the resolved facts (5.5/5.6), and only
    /// `accept_staged_commit` advances the epoch. The Delivery Service
    /// totally-orders commits and signaling handlers run serially, so at
    /// most one commit is outstanding per group at a time.
    pending_commits: HashMap<Vec<u8>, StagedCommit>,
    /// Next media sender serial. Lives only in this struct: no export sets it
    /// or accepts a caller-chosen serial (F2 3.2). A `u64` so exhaustion at
    /// `2^32` is representable and the counter never wraps.
    next_serial: u64,
    /// Serials issued by `allocate_sender_key` and not retired, per group.
    live_serials: HashMap<Vec<u8>, HashSet<u32>>,
}

#[wasm_bindgen]
impl LatchClient {
    /// `identity` is the stable client id (UTF-8 clientId). A fresh signature
    /// key pair is generated per instance.
    #[wasm_bindgen(constructor)]
    pub fn new(identity: &[u8]) -> Result<LatchClient, JsError> {
        console_error_panic_hook::set_once();
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(CIPHERSUITE.signature_algorithm()).map_err(js_err)?;
        signer.store(provider.storage()).map_err(js_err)?;
        let credential = CredentialWithKey {
            credential: BasicCredential::new(identity.to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        Ok(LatchClient {
            provider,
            signer,
            credential,
            groups: HashMap::new(),
            pending_commits: HashMap::new(),
            next_serial: 0,
            live_serials: HashMap::new(),
        })
    }

    /// Generate a fresh KeyPackage, TLS-serialized, for upload to the DS.
    /// Private keys stay in the provider's storage. Advertises `latch_host`
    /// (0xFF01) in leaf capabilities so `required_capabilities` doesn't
    /// reject this client and it's eligible to become host (spec 5.1).
    pub fn key_package(&self) -> Result<Vec<u8>, JsError> {
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(latch_capabilities())
            .build(CIPHERSUITE, &self.provider, &self.signer, self.credential.clone())
            .map_err(js_err)?;
        bundle.key_package().tls_serialize_detached().map_err(js_err)
    }

    /// Test-only: a valid package with this client's identity that omits
    /// Latch's required capability, for exercising group-level Add rejection
    /// through the generated WASM boundary. Never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn incompatible_key_package_for_test(&self) -> Result<Vec<u8>, JsError> {
        let bundle = KeyPackage::builder()
            .build(CIPHERSUITE, &self.provider, &self.signer, self.credential.clone())
            .map_err(js_err)?;
        bundle.key_package().tls_serialize_detached().map_err(js_err)
    }

    /// Test-only (R3-H1 attack (a)): a package from this client with its
    /// HPKE init key replaced by zero bytes of the same length (1216 for the
    /// X-Wing suite, PQ-01) and the KeyPackage re-signed
    /// by this client's own signer. It still passes
    /// `verify_key_package_identity` and `KeyPackageIn::validate`, which is
    /// the attack, but no HPKE encryption to it can succeed. Built with
    /// OpenMLS's own test mutation API (`test_utils::frankenstein`), so the
    /// encoding and signature labels are OpenMLS's, not a copy of them.
    /// Synthetic identity only; never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn zero_init_key_package_for_test(&self) -> Result<Vec<u8>, JsError> {
        let mut package = self.franken_key_package_for_test()?;
        package.payload.init_key = vec![0u8; package.payload.init_key.as_slice().len()].into();
        package.resign_only_key_package(&self.signer);
        package.tls_serialize_detached().map_err(js_err)
    }

    /// Test-only (R3-H1 attack (b)): like `zero_init_key_package_for_test`,
    /// but zeros the leaf node's HPKE encryption key and re-signs both the
    /// leaf node and the KeyPackage. Never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn zero_leaf_encryption_key_package_for_test(&self) -> Result<Vec<u8>, JsError> {
        let mut package = self.franken_key_package_for_test()?;
        package.payload.leaf_node.payload.encryption_key =
            vec![0u8; package.payload.leaf_node.payload.encryption_key.as_slice().len()].into();
        package.resign(&self.signer);
        package.tls_serialize_detached().map_err(js_err)
    }

    /// Test-only (PQ-01 test 3): a valid, correctly signed package from this
    /// client on the pre-PQ-01 classical suite, as a tab still running the old
    /// WASM would publish. A hybrid group must refuse it as the guest's.
    /// Never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn classical_key_package_for_test(&self) -> Result<Vec<u8>, JsError> {
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(latch_capabilities())
            .build(
                Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519,
                &self.provider,
                &self.signer,
                self.credential.clone(),
            )
            .map_err(js_err)?;
        bundle.key_package().tls_serialize_detached().map_err(js_err)
    }

    /// Test-only (TEST-COMMIT-REFUSALS-3): this member's signed GroupInfo for
    /// `group_id`, ratchet tree included, TLS-serialized as an MlsMessageOut.
    /// It is what an outsider needs to build an external commit, so a JS test
    /// can send a real outsider's commit through the real `process_message`.
    /// No Latch path publishes a GroupInfo. Never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn export_group_info_for_test(&self, group_id: &[u8]) -> Result<Vec<u8>, JsError> {
        self.group(group_id)?
            .export_group_info(self.provider.crypto(), &self.signer, true)
            .map_err(js_err)?
            .to_bytes()
            .map_err(js_err)
    }

    /// Test-only (TEST-COMMIT-REFUSALS-3): as an outsider holding `group_info`
    /// (from `export_group_info_for_test`), build an external commit that joins
    /// the group, with the same OpenMLS calls as the native test
    /// `an_external_commit_stages_with_its_external_init_counted_in_other`.
    /// Returns the TLS-serialized commit. The outsider's own new group is
    /// dropped: the tests need only the commit the members receive.
    /// Synthetic identity only; never compiled into browser builds.
    #[cfg(feature = "test-utils")]
    pub fn external_commit_for_test(&self, group_info: &[u8]) -> Result<Vec<u8>, JsError> {
        let verifiable = match MlsMessageIn::tls_deserialize_exact(group_info)
            .map_err(js_err)?
            .extract()
        {
            MlsMessageBodyIn::GroupInfo(group_info) => group_info,
            _ => return Err(js_err("not a GroupInfo")),
        };
        let (_outsider_group, bundle) = MlsGroup::external_commit_builder()
            .with_config(
                MlsGroupJoinConfig::builder()
                    .use_ratchet_tree_extension(true)
                    .build(),
            )
            .build_group(&self.provider, verifiable, self.credential.clone())
            .map_err(js_err)?
            .leaf_node_parameters(
                LeafNodeParameters::builder()
                    .with_capabilities(latch_capabilities())
                    .build(),
            )
            .load_psks(self.provider.storage())
            .map_err(js_err)?
            .build(self.provider.rand(), self.provider.crypto(), &self.signer, |_| true)
            .map_err(js_err)?
            .finalize(&self.provider)
            .map_err(js_err)?;
        let (commit, _, _) = bundle.into_contents();
        commit.to_bytes().map_err(js_err)
    }

    /// Host preflight check 3 of spec 1.7 (Slice D write-back: a read-only
    /// surface not listed in section 5): does this serialized KeyPackage
    /// validate and name exactly `expected_identity`? It builds no commit and
    /// emits no Welcome, so the host can run it before `add_member` and keep
    /// the uniform failure path of 1.7. A package that does not deserialize,
    /// does not validate, or names anyone else is `false` rather than a
    /// thrown error: an error would be a distinguishable failure.
    pub fn verify_key_package_identity(&self, key_package: &[u8], expected_identity: &[u8]) -> bool {
        let kp_in = match KeyPackageIn::tls_deserialize_exact(key_package) {
            Ok(kp_in) => kp_in,
            Err(_) => return false,
        };
        match kp_in.validate(self.provider.crypto(), ProtocolVersion::Mls10) {
            Ok(kp) => kp.leaf_node().credential().serialized_content() == expected_identity,
            Err(_) => false,
        }
    }

    /// Creator side: start a new group with a chosen id (the room id bytes).
    /// Sets `latch_host` to the creator's own leaf signature key and a
    /// `RequiredCapabilities` listing `0xFF01`, both wholesale in the initial
    /// GroupContext extension set (spec 1.9, 3.7, 5.2).
    pub fn create_group(&mut self, group_id: &[u8]) -> Result<(), JsError> {
        let signature_key = self.signer.to_public_vec();
        let client_id = self.credential.credential.serialized_content().to_vec();
        let extensions = latch_host_extensions(&signature_key, &client_id)?;
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .capabilities(latch_capabilities())
            .with_group_context_extensions(extensions)
            .build();
        let group = MlsGroup::new_with_group_id(
            &self.provider,
            &self.signer,
            &config,
            GroupId::from_slice(group_id),
            self.credential.clone(),
        )
        .map_err(js_err)?;
        self.groups.insert(group_id.to_vec(), group);
        Ok(())
    }

    /// Read the current `latch_host` from group state: `{ latchHost: { signatureKey, clientId } }`
    /// (spec 5.3). New joiners read this from the Welcome's GroupInfo, never from the server.
    pub fn group_extensions(&self, group_id: &[u8]) -> Result<JsValue, JsError> {
        let group = self.group(group_id)?;
        let unknown = group
            .extensions()
            .unknown(LATCH_HOST_EXTENSION_TYPE)
            .ok_or_else(|| js_err("group has no latch_host extension"))?;
        let (signature_key, client_id) = decode_latch_host(&unknown.0)?;
        to_js(&GroupExtensionsResult {
            latch_host: LatchHostInfo { signature_key, client_id },
        })
    }

    /// Host side: hand off (or (re)assert) the `latch_host` role. Derives the
    /// full GroupContext extension set from the group's current extensions
    /// with only `latch_host` replaced (5.4) — never a hardcoded set, so a
    /// GCE extension added later by another mechanism isn't silently dropped.
    /// `consume_proposal_store(false)` (5.11) is defence in depth: 5.10 means
    /// the pending-proposal store is never populated by a relayed proposal in
    /// the first place, but this ensures a `set_host` commit never sweeps it.
    /// Returns the commit bytes; the current host must be the caller (checked
    /// receiver-side by every S1b client, including the sender, via 5.5/3.7).
    pub fn set_host(&mut self, group_id: &[u8], signature_key: &[u8], client_id: &[u8]) -> Result<Vec<u8>, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let extensions = with_latch_host(group.extensions(), signature_key, client_id)?;
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_group_context_extensions(extensions)
            .map_err(js_err)?
            .load_psks(self.provider.storage())
            .map_err(js_err)?
            .build(self.provider.rand(), self.provider.crypto(), &self.signer, |_| true)
            .map_err(js_err)?
            .stage_commit(&self.provider)
            .map_err(js_err)?;
        let (commit, _, _) = bundle.into_contents();
        group.merge_pending_commit(&self.provider).map_err(js_err)?;
        commit.to_bytes().map_err(js_err)
    }

    /// Admin side: add a member from their TLS-serialized KeyPackage.
    /// Returns `{ commit, welcome }`; broadcast commit, unicast welcome.
    /// `consume_proposal_store(false)` + named `propose_adds` (5.11): this
    /// commit contains exactly the one Add named here, never whatever else
    /// happens to be sitting in the group's local proposal store. Defence in
    /// depth — 5.10 means that store is never populated by a relayed
    /// proposal in the first place — but `CommitBuilder` defaults to
    /// sweeping (`consume_proposal_store: true`), and `add_members` builds
    /// through that default, so this must opt out explicitly rather than
    /// relying on the store staying empty by happenstance.
    ///
    /// `expected_identity` is the member the admin means to add. The package is
    /// fetched through the server, so a valid, self-signed package naming anyone
    /// else (substituted, or minted by the server) is refused before a commit or
    /// Welcome exists.
    pub fn add_member(&mut self, group_id: &[u8], key_package: &[u8], expected_identity: &[u8]) -> Result<JsValue, JsError> {
        let added = self
            .add_member_inner(group_id, key_package, expected_identity)
            .map_err(AddMemberError::into_js)?;
        to_js(&added)
    }

    /// Joiner side: consume a TLS-serialized MlsMessageIn wrapping a Welcome.
    /// Returns the group id.
    pub fn join_from_welcome(&mut self, welcome_bytes: &[u8]) -> Result<Vec<u8>, JsError> {
        self.join_from_welcome_inner(welcome_bytes).map_err(js_err)
    }

    /// Process an inbound commit/proposal/app message (TLS-serialized MlsMessageIn).
    pub fn process_message(&mut self, group_id: &[u8], message: &[u8]) -> Result<JsValue, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let msg = MlsMessageIn::tls_deserialize_exact(message).map_err(js_err)?;
        let protocol_message = msg.try_into_protocol_message().map_err(js_err)?;
        let processed = group
            .process_message(&self.provider, protocol_message)
            .map_err(js_err)?;
        // Captured before `into_content()` (which consumes `processed`) and
        // resolved against the tree as it stands right now — pre-merge for a
        // commit, since merge hasn't happened yet below (spec 5.5).
        let sender_info = resolve_sender(group, processed.sender());
        let out = match processed.into_content() {
            ProcessedMessageContent::OwnPendingCommit => {
                group.merge_pending_commit(&self.provider).map_err(js_err)?;
                ProcessedResult { kind: "commit".into(), data: vec![], epoch: group.epoch().as_u64(), self_removed: false, removed: false, sender: sender_info, proposals: None, proposal_kind: None }
            }
            ProcessedMessageContent::OwnPrivateMessage => {
                return Err(js_err("unexpected own private message"));
            }
            ProcessedMessageContent::ApplicationMessage(app) => ProcessedResult {
                kind: "app".into(),
                data: app.into_bytes(),
                epoch: group.epoch().as_u64(),
                self_removed: false, removed: false,
                sender: sender_info, proposals: None, proposal_kind: None,
            },
            // A Latch client stores no relayed proposal at all (5.10, 1.12,
            // R7): unlike the old behaviour, this never calls
            // `store_pending_proposal`. The proposal is classified and then
            // simply dropped when this match arm ends — nothing is written
            // to the group's proposal store, so nothing is left for any
            // later commit to sweep by reference, whatever that commit's
            // flags say.
            ProcessedMessageContent::ProposalMessage(proposal) => {
                let proposal_kind = proposal_kind_str(proposal.proposal()).to_string();
                ProcessedResult {
                    kind: "proposal".into(),
                    data: vec![],
                    epoch: group.epoch().as_u64(),
                    self_removed: false, removed: false,
                    sender: sender_info, proposals: None,
                    proposal_kind: Some(proposal_kind),
                }
            }
            ProcessedMessageContent::ExternalJoinProposalMessage(proposal) => {
                let proposal_kind = proposal_kind_str(proposal.proposal()).to_string();
                ProcessedResult {
                    kind: "proposal".into(),
                    data: vec![],
                    epoch: group.epoch().as_u64(),
                    self_removed: false, removed: false,
                    sender: sender_info, proposals: None,
                    proposal_kind: Some(proposal_kind),
                }
            }
            // Staged, not merged (5.7). `group.epoch()` below is therefore
            // still the pre-commit epoch — see Risk A: sender/proposal facts
            // and this epoch are both read from state as it stood before
            // this commit, never after. The caller's policy layer decides
            // accept or reject from those facts; only `accept_staged_commit`
            // advances the epoch, and `reject_staged_commit` leaves it here.
            ProcessedMessageContent::StagedCommitMessage(staged_commit) => {
                let self_removed = staged_commit.self_removed();
                // Built from the resolved proposal queue (5.6), so a Remove
                // reached by reference counts the same as an inline one.
                let proposals = resolve_proposals(group, &staged_commit)?;
                let removed = !proposals.remove.is_empty();
                let epoch = group.epoch().as_u64();
                self.stage_remote_commit(group_id, *staged_commit).map_err(js_err)?;
                ProcessedResult {
                    kind: "commit".into(),
                    data: vec![],
                    epoch,
                    self_removed,
                    removed,
                    sender: sender_info,
                    proposals: Some(proposals),
                    proposal_kind: None,
                }
            }
        };
        to_js(&out)
    }

    /// Seal a chat payload as an MLS application message to the room group
    /// (UX-04). Returns TLS-serialized MlsMessageOut bytes for a `chat` frame.
    pub fn create_app_message(&mut self, group_id: &[u8], plaintext: &[u8]) -> Result<Vec<u8>, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let out = group
            .create_message(&self.provider, &self.signer, plaintext)
            .map_err(js_err)?;
        out.to_bytes().map_err(js_err)
    }

    /// Open a chat frame (UX-04, plan D3/D4). Anything that is not a
    /// PrivateMessage carrying application content at the group's current
    /// epoch is refused before `process_message` runs, so a commit or proposal
    /// put in a chat frame is never decrypted, staged or counted here, and a
    /// message from another epoch is refused whatever retention OpenMLS keeps.
    pub fn open_app_message(&mut self, group_id: &[u8], message: &[u8]) -> Result<JsValue, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let msg = MlsMessageIn::tls_deserialize_exact(message).map_err(js_err)?;
        let protocol_message = msg.try_into_protocol_message().map_err(js_err)?;
        if protocol_message.wire_format() != WireFormat::PrivateMessage
            || protocol_message.content_type() != ContentType::Application
        {
            return Err(js_err("not an application message"));
        }
        if protocol_message.epoch() != group.epoch() {
            return Err(js_err("application message from another epoch"));
        }
        let processed = group
            .process_message(&self.provider, protocol_message)
            .map_err(js_err)?;
        let sender = resolve_sender(group, processed.sender());
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(app) => to_js(&OpenedAppMessage { data: app.into_bytes(), sender }),
            _ => Err(js_err("not an application message")),
        }
    }

    /// Merge a commit `process_message` staged but did not merge (5.7),
    /// once the caller's policy layer has decided to accept it (3.6, 3.7).
    /// Returns the new epoch. Errors if there is no staged commit for this
    /// group — i.e. if this is called without a preceding `process_message`
    /// that returned an unresolved `kind: "commit"`.
    pub fn accept_staged_commit(&mut self, group_id: &[u8]) -> Result<u64, JsError> {
        let staged = self
            .pending_commits
            .remove(group_id)
            .ok_or_else(|| js_err("no staged commit for group"))?;
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        group.merge_staged_commit(&self.provider, staged).map_err(js_err)?;
        Ok(group.epoch().as_u64())
    }

    /// Discard a commit `process_message` staged but did not merge (5.7),
    /// without applying it. Per 3.6: the group "stays at the honest epoch
    /// and keeps decrypting normally" — this does not touch group state at
    /// all, it only drops the staged commit so it cannot later be merged.
    pub fn reject_staged_commit(&mut self, group_id: &[u8]) -> Result<(), JsError> {
        self.pending_commits
            .remove(group_id)
            .ok_or_else(|| js_err("no staged commit for group"))?;
        Ok(())
    }

    /// Admin side: remove a member by leaf index. Returns the commit bytes.
    /// `consume_proposal_store(false)` + named `propose_removals` (5.11),
    /// same rationale as `add_member`: this commit removes exactly the one
    /// leaf named here, never anything else queued in the local store.
    pub fn remove_member(&mut self, group_id: &[u8], leaf_index: u32) -> Result<Vec<u8>, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_removals([LeafNodeIndex::new(leaf_index)])
            .load_psks(self.provider.storage())
            .map_err(js_err)?
            .build(self.provider.rand(), self.provider.crypto(), &self.signer, |_| true)
            .map_err(js_err)?
            .stage_commit(&self.provider)
            .map_err(js_err)?;
        let (commit, _, _group_info) = bundle.into_contents();
        group.merge_pending_commit(&self.provider).map_err(js_err)?;
        commit.to_bytes().map_err(js_err)
    }

    /// Admin side: remove several members in one commit, by leaf index.
    /// Same rationale as `remove_member` (5.11): the commit removes exactly
    /// the leaves named here, never anything else queued in the local store.
    /// Ruling k: a frozen room's survivor removes the departed host and the
    /// departed admin together, in a single commit.
    pub fn remove_members(
        &mut self,
        group_id: &[u8],
        leaf_indices: &[u32],
    ) -> Result<Vec<u8>, JsError> {
        if leaf_indices.is_empty() {
            return Err(js_err("no leaves to remove"));
        }
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_removals(leaf_indices.iter().map(|index| LeafNodeIndex::new(*index)))
            .load_psks(self.provider.storage())
            .map_err(js_err)?
            .build(self.provider.rand(), self.provider.crypto(), &self.signer, |_| true)
            .map_err(js_err)?
            .stage_commit(&self.provider)
            .map_err(js_err)?;
        let (commit, _, _group_info) = bundle.into_contents();
        group.merge_pending_commit(&self.provider).map_err(js_err)?;
        commit.to_bytes().map_err(js_err)
    }

    /// Voluntary leave: returns a Remove-by-value proposal to broadcast.
    /// Another member must commit it (see `commit_pending`).
    ///
    /// Legacy / not part of S1b: voluntary self-remove is out of scope for
    /// S1b (spec 7.16, finding 2) and no S1b client path calls this. Kept
    /// for compatibility with callers that predate S1b; do not build new
    /// S1b behavior on it. Since 5.10, a proposal this emits is discarded
    /// on receipt by any S1b client's `process_message` rather than stored,
    /// so `commit_pending` below can no longer act on it either.
    pub fn leave_group(&mut self, group_id: &[u8]) -> Result<Vec<u8>, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let msg = group.leave_group(&self.provider, &self.signer).map_err(js_err)?;
        msg.to_bytes().map_err(js_err)
    }

    /// Commit whatever proposals are pending (e.g. a leave proposal).
    /// Returns `{ commit, welcome }` (welcome empty if none).
    ///
    /// Legacy / not part of S1b: kept in place at the owner's direction
    /// (deferred to the browser-client policy migration rather than removed
    /// here). Deliberately left at OpenMLS's default
    /// `consume_proposal_store: true` — unlike `add_member`/`remove_member`/
    /// `set_host` (5.11), this is not one of the "S1b commit paths" that
    /// spec 5.11 requires `consume_proposal_store(false)` on; only "any
    /// replacement for `commit_pending`" is. Since 5.10 means the local
    /// store is never populated by anything received over the wire, this is
    /// functionally an inert no-op commit in every S1b flow today — it has
    /// nothing left to sweep, which is a property of 5.10, not of this
    /// function opting out of anything.
    pub fn commit_pending(&mut self, group_id: &[u8]) -> Result<JsValue, JsError> {
        let group = self.groups.get_mut(group_id).ok_or_else(|| js_err("unknown group"))?;
        let (commit, welcome_opt, _group_info) = group
            .commit_to_pending_proposals(&self.provider, &self.signer)
            .map_err(js_err)?;
        group.merge_pending_commit(&self.provider).map_err(js_err)?;
        let welcome = match welcome_opt {
            Some(w) => {
                let w_in: MlsMessageIn = w.into();
                w_in.tls_serialize_detached().map_err(js_err)?
            }
            None => Vec::new(),
        };
        to_js(&CommitBundle {
            commit: commit.to_bytes().map_err(js_err)?,
            welcome,
        })
    }

    /// Exporter secret for frame encryption; call after every epoch change.
    pub fn export_media_key(&self, group_id: &[u8]) -> Result<Vec<u8>, JsError> {
        let group = self.group(group_id)?;
        group
            .export_secret(self.provider.crypto(), MEDIA_LABEL, group_id, 32)
            .map_err(js_err)
    }

    pub fn epoch(&self, group_id: &[u8]) -> Result<u64, JsError> {
        Ok(self.group(group_id)?.epoch().as_u64())
    }

    /// The current epoch's authenticator (RFC 9420 section 8.7): equal on every member that
    /// holds the same group state, and new at every epoch. The room shows a short code made
    /// from it, so people can compare codes aloud and know no one sees a different room.
    pub fn epoch_authenticator(&self, group_id: &[u8]) -> Result<Vec<u8>, JsError> {
        Ok(self.group(group_id)?.epoch_authenticator().as_slice().to_vec())
    }

    pub fn has_group(&self, group_id: &[u8]) -> bool {
        self.groups.contains_key(group_id)
    }

    /// Member list as `[{ index, identity, signatureKey }]` (5.8).
    pub fn members(&self, group_id: &[u8]) -> Result<JsValue, JsError> {
        let group = self.group(group_id)?;
        let list: Vec<MemberInfo> = group
            .members()
            .map(|m| MemberInfo {
                index: m.index.u32(),
                identity: m.credential.serialized_content().to_vec(),
                signature_key: m.signature_key.clone(),
            })
            .collect();
        to_js(&list)
    }

    /// This client's own leaf index in the group (5.9), for the
    /// lowest-leaf-index frozen-room ordering (spec 3.6).
    pub fn self_leaf_index(&self, group_id: &[u8]) -> Result<u32, JsError> {
        Ok(self.group(group_id)?.own_leaf_index().u32())
    }

    /// Drop group state (after being removed or leaving). The group's live
    /// serials die with it; `next_serial` is never rewound.
    pub fn delete_group(&mut self, group_id: &[u8]) {
        self.groups.remove(group_id);
        self.live_serials.remove(group_id);
    }

    /// Direct chats (owner ruling 2026-11-23): one two-person MLS group per
    /// pair, made on the first message. The creator calls `create_group` with
    /// a fresh random id, then this to add the peer. The peer's package comes
    /// through the server, so it must carry the very signature key the peer
    /// holds in the room group (`room_group_id`), not just its identity: a
    /// package the server minted under the peer's name is refused before a
    /// commit or Welcome exists. Only a group holding just this client may
    /// grow this way, so the room group can never be added to here. Returns
    /// the Welcome for the peer; the creator's side is merged and ready.
    pub fn add_pair_member(
        &mut self,
        pair_group_id: &[u8],
        key_package: &[u8],
        room_group_id: &[u8],
        peer_identity: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        self.add_pair_member_inner(pair_group_id, key_package, room_group_id, peer_identity)
            .map_err(js_err)
    }

    /// Peer side of `add_pair_member`: join a pair group from its Welcome.
    /// Refused, with nothing kept, unless the group is new to this client and
    /// holds exactly two members: this client, and `peer_identity` with the
    /// signature key that member holds in the room group. Returns the pair
    /// group id.
    pub fn join_pair_from_welcome(
        &mut self,
        welcome_bytes: &[u8],
        room_group_id: &[u8],
        peer_identity: &[u8],
    ) -> Result<Vec<u8>, JsError> {
        self.join_pair_from_welcome_inner(welcome_bytes, room_group_id, peer_identity)
            .map_err(js_err)
    }

    /// Media v2 (F2 3.2): issue the next worker serial for this client and
    /// its AES key at the committed epoch: `{ serial, key }`. The serial comes
    /// from a counter inside this struct; there is no way to name one.
    pub fn allocate_sender_key(&mut self, group_id: &[u8]) -> Result<JsValue, JsError> {
        let (serial, key) = self.allocate_sender_key_inner(group_id).map_err(js_err)?;
        to_js(&SenderKeyAllocation { serial, key })
    }

    /// Media v2 (F2 3.2): the key for a serial this client issued and has not
    /// retired, at the current committed epoch. No epoch argument.
    pub fn sender_key(&self, group_id: &[u8], serial: u32) -> Result<Vec<u8>, JsError> {
        self.sender_key_inner(group_id, serial).map_err(js_err)
    }

    /// Media v2 (F2 3.2): mark a serial dead. Idempotent; never live again.
    pub fn retire_sender_serial(&mut self, group_id: &[u8], serial: u32) {
        self.retire_sender_serial_inner(group_id, serial);
    }

    /// Media v2 (contract 1, F2 3.1): the committed-epoch descriptor. u64 values
    /// cross as BigInt. Carries no root for the self leaf.
    pub fn media_epoch_descriptor(&self, group_id: &[u8]) -> Result<JsValue, JsError> {
        let descriptor = self.media_epoch_descriptor_inner(group_id).map_err(js_err)?;
        descriptor
            .serialize(&serde_wasm_bindgen::Serializer::new().serialize_large_number_types_as_bigints(true))
            .map_err(js_err)
    }
}

impl LatchClient {
    /// A fresh key package from this client in OpenMLS's mutable test form.
    #[cfg(feature = "test-utils")]
    fn franken_key_package_for_test(
        &self,
    ) -> Result<openmls::test_utils::frankenstein::FrankenKeyPackage, JsError> {
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(latch_capabilities())
            .build(CIPHERSUITE, &self.provider, &self.signer, self.credential.clone())
            .map_err(js_err)?;
        Ok(bundle.key_package().clone().into())
    }

    /// A package whose init key has `zeroed` set to zero bytes, re-signed by
    /// this client (PQ-01: one X-Wing half at a time).
    #[cfg(all(test, feature = "test-utils"))]
    fn init_key_zeroed_for_test(&self, zeroed: std::ops::Range<usize>) -> Result<Vec<u8>, JsError> {
        let mut package = self.franken_key_package_for_test()?;
        let mut key = package.payload.init_key.as_slice().to_vec();
        key[zeroed].fill(0);
        package.payload.init_key = key.into();
        package.resign_only_key_package(&self.signer);
        package.tls_serialize_detached().map_err(js_err)
    }

    /// Native-testable body of `join_from_welcome`: a Welcome whose
    /// GroupContext is not a valid media v2 profile is refused before the group
    /// exists on this client.
    fn join_from_welcome_inner(&mut self, welcome_bytes: &[u8]) -> Result<Vec<u8>, String> {
        let msg = MlsMessageIn::tls_deserialize_exact(welcome_bytes).map_err(|e| e.to_string())?;
        let welcome = match msg.extract() {
            MlsMessageBodyIn::Welcome(welcome) => welcome,
            _ => return Err("message is not a Welcome".to_string()),
        };
        let config = MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .build();
        let staged = StagedWelcome::new_from_welcome(&self.provider, &config, welcome, None)
            .map_err(|e| e.to_string())?;
        validate_media_profile(staged.group_context().extensions().iter())?;
        let group = staged.into_group(&self.provider).map_err(|e| e.to_string())?;
        let gid = group.group_id().as_slice().to_vec();
        self.groups.insert(gid.clone(), group);
        Ok(gid)
    }

    /// Native-testable tail of `process_message`'s StagedCommit arm: refuse a
    /// commit that would leave the media profile invalid, else hold it staged.
    fn stage_remote_commit(&mut self, group_id: &[u8], staged: StagedCommit) -> Result<(), String> {
        let group = self.groups.get(group_id).ok_or_else(|| "unknown group".to_string())?;
        check_staged_media_profile(group, &staged)?;
        self.pending_commits.insert(group_id.to_vec(), staged);
        Ok(())
    }

    /// The one gate for every media export (contract 1, :51; F2 3.2). The group
    /// must exist, have no commit staged (ours or a received one), still be
    /// active (not removed), sit at the pinned suite and carry a valid media v2
    /// profile. Every media export calls this first.
    fn media_group(&self, group_id: &[u8]) -> Result<&MlsGroup, String> {
        let group = self.groups.get(group_id).ok_or_else(|| "unknown group".to_string())?;
        if self.pending_commits.contains_key(group_id) || group.pending_commit().is_some() {
            return Err("a commit is staged: media keys are unavailable until it is accepted or rejected".to_string());
        }
        if !group.is_active() {
            return Err("this client was removed from the group".to_string());
        }
        if group.ciphersuite() != CIPHERSUITE {
            return Err(format!(
                "group ciphersuite {:?} is not the pinned {:?}",
                group.ciphersuite(),
                CIPHERSUITE
            ));
        }
        validate_media_profile(group.extensions().iter())?;
        Ok(group)
    }

    /// The sender root R for `leaf` at the group's committed epoch, with C built
    /// from the group's own GroupContext and suite.
    fn sender_root(&self, group: &MlsGroup, leaf: u32) -> Result<Vec<u8>, String> {
        // `MlsGroup::export_group_context()` is test-utils-only in openmls 0.9.0
        // (group/mls_group/mod.rs:1126); the same GroupContext is public here.
        let group_context = group
            .public_group()
            .group_context()
            .tls_serialize_detached()
            .map_err(|e| e.to_string())?;
        let context_hash = self
            .provider
            .crypto()
            .hash(HashType::Sha2_256, &group_context)
            .map_err(|e| format!("context hash failed: {e:?}"))?;
        let context = sender_exporter_context(
            u16::from(group.ciphersuite()),
            group.epoch().as_u64(),
            leaf,
            group.group_id().as_slice(),
            &context_hash,
        )?;
        group
            .export_secret(self.provider.crypto(), SENDER_ROOT_LABEL, &context, 32)
            .map_err(|e| format!("media exporter failed: {e}"))
    }

    fn allocate_sender_key_inner(&mut self, group_id: &[u8]) -> Result<(u32, Vec<u8>), String> {
        self.media_group(group_id)?;
        if self.next_serial > u32::MAX as u64 {
            return Err("media sender serials exhausted: rejoin required".to_string());
        }
        // Consumed before anything is derived or returned: a failure below
        // still burns the serial, and it is never issued twice.
        let serial = self.next_serial as u32;
        self.next_serial += 1;
        let group = self.media_group(group_id)?;
        let root = self.sender_root(group, group.own_leaf_index().u32())?;
        let key = worker_key(self.provider.crypto(), &root, serial, FRAME_SUITE)?;
        self.live_serials.entry(group_id.to_vec()).or_default().insert(serial);
        Ok((serial, key))
    }

    fn sender_key_inner(&self, group_id: &[u8], serial: u32) -> Result<Vec<u8>, String> {
        let group = self.media_group(group_id)?;
        let live = self.live_serials.get(group_id).is_some_and(|set| set.contains(&serial));
        if !live {
            return Err(format!("serial {serial} is not a live serial issued by this client"));
        }
        let root = self.sender_root(group, group.own_leaf_index().u32())?;
        worker_key(self.provider.crypto(), &root, serial, FRAME_SUITE)
    }

    fn retire_sender_serial_inner(&mut self, group_id: &[u8], serial: u32) {
        if let Some(set) = self.live_serials.get_mut(group_id) {
            set.remove(&serial);
        }
    }

    fn media_epoch_descriptor_inner(&self, group_id: &[u8]) -> Result<MediaEpochDescriptor, String> {
        let group = self.media_group(group_id)?;
        // `MlsGroup::export_group_context()` is test-utils-only in openmls 0.9.0
        // (group/mls_group/mod.rs:1126); the same GroupContext is public here.
        let group_context = group
            .public_group()
            .group_context()
            .tls_serialize_detached()
            .map_err(|e| e.to_string())?;
        let context_hash = self
            .provider
            .crypto()
            .hash(HashType::Sha2_256, &group_context)
            .map_err(|e| format!("context hash failed: {e:?}"))?;
        let self_leaf = group.own_leaf_index().u32();
        let roster: Vec<u32> = group.members().map(|m| m.index.u32()).collect();
        let mut roots = Vec::new();
        for leaf in roster.iter().copied().filter(|leaf| *leaf != self_leaf) {
            roots.push(LeafRoot { leaf, root: self.sender_root(group, leaf)? });
        }
        Ok(MediaEpochDescriptor {
            epoch: group.epoch().as_u64(),
            context_hash,
            self_leaf,
            roster,
            roots,
        })
    }

    fn group(&self, group_id: &[u8]) -> Result<&MlsGroup, JsError> {
        self.groups.get(group_id).ok_or_else(|| js_err("unknown group"))
    }

    /// The signature key `identity` holds in the room group, if it is a member
    /// other than this client.
    fn room_signature_key(&self, room_group_id: &[u8], identity: &[u8]) -> Result<Vec<u8>, String> {
        let own = self.credential.credential.serialized_content();
        if identity == own {
            return Err("a pair needs another member".to_string());
        }
        let room = self.groups.get(room_group_id).ok_or_else(|| "unknown room group".to_string())?;
        room.members()
            .find(|m| m.credential.serialized_content() == identity)
            .map(|m| m.signature_key)
            .ok_or_else(|| "peer is not a member of the room group".to_string())
    }

    fn add_pair_member_inner(
        &mut self,
        pair_group_id: &[u8],
        key_package: &[u8],
        room_group_id: &[u8],
        peer_identity: &[u8],
    ) -> Result<Vec<u8>, String> {
        if pair_group_id == room_group_id {
            return Err("the room group is not a pair group".to_string());
        }
        let expected_key = self.room_signature_key(room_group_id, peer_identity)?;
        let pair = self.groups.get(pair_group_id).ok_or_else(|| "unknown pair group".to_string())?;
        if pair.members().count() != 1 {
            return Err("a pair group takes one peer, once".to_string());
        }
        let kp = KeyPackageIn::tls_deserialize_exact(key_package)
            .map_err(|e| e.to_string())?
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(|e| e.to_string())?;
        if kp.leaf_node().signature_key().as_slice() != expected_key.as_slice() {
            return Err("key package signature key is not the peer's room key".to_string());
        }
        let added = self
            .add_member_inner(pair_group_id, key_package, peer_identity)
            .map_err(|e| match e {
                AddMemberError::Guest(m) | AddMemberError::Fatal(m) => m,
            })?;
        Ok(added.welcome)
    }

    fn join_pair_from_welcome_inner(
        &mut self,
        welcome_bytes: &[u8],
        room_group_id: &[u8],
        peer_identity: &[u8],
    ) -> Result<Vec<u8>, String> {
        let expected_key = self.room_signature_key(room_group_id, peer_identity)?;
        let msg = MlsMessageIn::tls_deserialize_exact(welcome_bytes).map_err(|e| e.to_string())?;
        let welcome = match msg.extract() {
            MlsMessageBodyIn::Welcome(welcome) => welcome,
            _ => return Err("message is not a Welcome".to_string()),
        };
        let config = MlsGroupJoinConfig::builder()
            .use_ratchet_tree_extension(true)
            .build();
        let staged = StagedWelcome::new_from_welcome(&self.provider, &config, welcome, None)
            .map_err(|e| e.to_string())?;
        let gid = staged.group_context().group_id().as_slice().to_vec();
        if gid.as_slice() == room_group_id || self.groups.contains_key(&gid) {
            return Err("a pair Welcome must make a new group".to_string());
        }
        if staged.group_context().ciphersuite() != CIPHERSUITE {
            return Err("pair group is not on the pinned ciphersuite".to_string());
        }
        validate_media_profile(staged.group_context().extensions().iter())?;
        let own_key = self.signer.to_public_vec();
        let own_identity = self.credential.credential.serialized_content().to_vec();
        let members: Vec<Member> = staged.members().collect();
        let is = |m: &Member, identity: &[u8], key: &[u8]| {
            m.credential.serialized_content() == identity && m.signature_key.as_slice() == key
        };
        let holds_self = members.iter().any(|m| is(m, &own_identity, &own_key));
        let holds_peer = members.iter().any(|m| is(m, peer_identity, &expected_key));
        if members.len() != 2 || !holds_self || !holds_peer {
            return Err("a pair Welcome must hold exactly this client and the peer".to_string());
        }
        let group = staged.into_group(&self.provider).map_err(|e| e.to_string())?;
        self.groups.insert(gid.clone(), group);
        Ok(gid)
    }

    fn add_member_inner(
        &mut self,
        group_id: &[u8],
        key_package: &[u8],
        expected_identity: &[u8],
    ) -> Result<CommitBundle, AddMemberError> {
        let group = self
            .groups
            .get_mut(group_id)
            .ok_or_else(|| AddMemberError::fatal("unknown group"))?;
        let kp_in = KeyPackageIn::tls_deserialize_exact(key_package).map_err(AddMemberError::guest)?;
        let kp = kp_in
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(AddMemberError::guest)?;
        if kp.leaf_node().credential().serialized_content() != expected_identity {
            return Err(AddMemberError::guest(
                "key package identity does not match the member being added",
            ));
        }
        // PQ-01 D3(ii): a package made for another suite (a stale tab still
        // running the classical build) is refused by name, before the trial
        // seals, so the refusal does not depend on that suite's init key
        // happening to fail the group suite's HPKE seal.
        if kp.ciphersuite() != CIPHERSUITE {
            return Err(AddMemberError::guest(format!(
                "key package ciphersuite {:?} does not match the group's ciphersuite {:?}",
                kp.ciphersuite(),
                CIPHERSUITE
            )));
        }
        // C1: every admitted leaf must advertise latch_media_profile (0xFF02) in
        // its signed capabilities. Checked here, by name, before any commit or
        // Welcome exists, so the refusal is ours and guest-coded rather than an
        // incidental OpenMLS error from deep inside `build`.
        if !kp
            .leaf_node()
            .capabilities()
            .extensions()
            .contains(&ExtensionType::Unknown(LATCH_MEDIA_EXTENSION_TYPE))
        {
            return Err(AddMemberError::guest(
                "key package does not advertise latch_media_profile (0xFF02) support",
            ));
        }
        // R3-H1: validation accepts a re-signed package whose init key or leaf
        // encryption key is not a usable HPKE public key (all zeros, say).
        // OpenMLS then fails deep inside the commit, encrypting the Welcome
        // to the init key or a later UpdatePath to the leaf key, as a
        // `LibraryError` the host can't tell from its own faults. One
        // throwaway HPKE encryption to each key, before the group is touched,
        // makes that a guest-coded refusal instead.
        trial_hpke_seal(&self.provider, kp.hpke_init_key().as_slice(), "init key")?;
        trial_hpke_seal(
            &self.provider,
            &hpke_public_key_bytes(kp.leaf_node().encryption_key())?,
            "leaf encryption key",
        )?;
        let builder = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_adds([kp])
            .force_self_update(true)
            .load_psks(self.provider.storage())
            .map_err(AddMemberError::fatal)?;
        let builder = builder
            .build(self.provider.rand(), self.provider.crypto(), &self.signer, |_| true)
            .map_err(|error| {
                if guest_controls_add_build_error(&error) {
                    AddMemberError::guest(error)
                } else {
                    AddMemberError::fatal(error)
                }
            })?;
        let bundle = builder
            .stage_commit(&self.provider)
            .map_err(AddMemberError::fatal)?;
        let welcome: MlsMessageOut = bundle
            .to_welcome_msg()
            .ok_or_else(|| AddMemberError::fatal("no welcome produced for add"))?;
        let (commit, _, _group_info) = bundle.into_contents();
        group
            .merge_pending_commit(&self.provider)
            .map_err(AddMemberError::fatal)?;
        let welcome_in: MlsMessageIn = welcome.into();
        Ok(CommitBundle {
            commit: commit.to_bytes().map_err(AddMemberError::fatal)?,
            welcome: welcome_in
                .tls_serialize_detached()
                .map_err(AddMemberError::fatal)?,
        })
    }

}

// Native `cargo test` (not `npm run test:mls`): these run on the host target
// rather than wasm32, so they only exercise LatchClient methods with plain
// Rust return types (JsValue-returning methods abort outside a JS engine —
// confirmed empirically, not by assumption). They exist to seed the local
// proposal store directly via OpenMLS's own `propose_remove_member`, which
// no `LatchClient` export does — the only way to construct the "a proposal
// is somehow present in the store" precondition spec item 8 asks for.
#[cfg(test)]
mod tests {
    use super::*;

    // Mirrors `LatchClient::add_member` exactly (same commit_builder shape),
    // but returns plain bytes instead of JsValue so it's callable natively.
    fn add_member_native(alice: &mut LatchClient, group_id: &[u8], kp_bytes: &[u8]) -> Vec<u8> {
        let group = alice.groups.get_mut(group_id).unwrap();
        let kp_in = KeyPackageIn::tls_deserialize_exact(kp_bytes).unwrap();
        let kp = kp_in.validate(alice.provider.crypto(), ProtocolVersion::Mls10).unwrap();
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_adds([kp])
            .force_self_update(true)
            .load_psks(alice.provider.storage())
            .unwrap()
            .build(alice.provider.rand(), alice.provider.crypto(), &alice.signer, |_| true)
            .unwrap()
            .stage_commit(&alice.provider)
            .unwrap();
        let welcome = bundle.to_welcome_msg().unwrap();
        let (_commit, _, _) = bundle.into_contents();
        group.merge_pending_commit(&alice.provider).unwrap();
        let welcome_in: MlsMessageIn = welcome.into();
        welcome_in.tls_serialize_detached().unwrap()
    }

    // PSK-UPGRADE-GUARD-1: builds one commit at `client` carrying exactly `proposals`
    // (plus the forced self-update), stages it locally and returns its wire bytes
    // without merging, so the caller decides what the committer does next.
    fn commit_bytes_with(client: &mut LatchClient, group_id: &[u8], proposals: Vec<Proposal>) -> Vec<u8> {
        let group = client.groups.get_mut(group_id).unwrap();
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .add_proposals(proposals)
            .force_self_update(true)
            .load_psks(client.provider.storage())
            .unwrap()
            .build(client.provider.rand(), client.provider.crypto(), &client.signer, |_| true)
            .unwrap()
            .stage_commit(&client.provider)
            .unwrap();
        let (commit, _, _) = bundle.into_contents();
        commit.to_bytes().unwrap()
    }

    /// PSK-UPGRADE-GUARD-1 (board, Low): a Latch receiver is never given an
    /// external PSK (`lib.rs` stores none), so a commit that names one must be
    /// refused by OpenMLS's own PSK validation (valn1205) before anything is
    /// staged or merged, and the group must stay usable. The day a future
    /// OpenMLS lets such a commit stage, this test fails.
    #[test]
    fn receiver_without_the_external_psk_rejects_a_psk_commit_and_stays_usable() {
        // Not in the prelude at OpenMLS 0.9.0 (prelude.rs:59-60 keeps the psk exports commented out).
        use openmls::schedule::{errors::PskError, PreSharedKeyId};
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let room = b"room".to_vec();
        alice.create_group(&room).unwrap();
        let w = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        bob.join_from_welcome(&w).unwrap();

        // Alice holds an external PSK that Bob was never given.
        let psk_id = PreSharedKeyId::external(b"latch-upgrade-psk".to_vec(), vec![7u8; 32]);
        psk_id.store(&alice.provider, &[0x42u8; 32]).unwrap();
        let psk_commit = commit_bytes_with(
            &mut alice,
            &room,
            vec![Proposal::PreSharedKey(Box::new(PreSharedKeyProposal::new(psk_id)))],
        );

        let (epoch_before, members_before) = {
            let group = bob.groups.get(&room).unwrap();
            (group.epoch().as_u64(), group.members().count())
        };

        // Bob's receiver path, as lib.rs process_message runs it: OpenMLS must refuse
        // the commit itself; resolve_proposals and stage_remote_commit are never reached.
        let err = {
            let group = bob.groups.get_mut(&room).unwrap();
            let msg = MlsMessageIn::tls_deserialize_exact(&psk_commit).unwrap();
            let pm = msg.try_into_protocol_message().unwrap();
            group
                .process_message(&bob.provider, pm)
                .err()
                .expect("a commit naming a PSK the receiver does not hold must be rejected")
        };
        assert!(
            matches!(
                err,
                ProcessMessageError::InvalidCommit(StageCommitError::PskError(PskError::KeyNotFound))
            ),
            "unexpected rejection: {err:?}"
        );
        {
            let group = bob.groups.get(&room).unwrap();
            assert_eq!(group.epoch().as_u64(), epoch_before, "the receiver's epoch must not move");
            assert_eq!(group.members().count(), members_before, "the member count must not change");
            assert!(group.pending_commit().is_none(), "nothing may be staged at the receiver");
        }

        // The group stays usable: Alice drops the refused commit and sends an honest one.
        alice.groups.get_mut(&room).unwrap().clear_pending_commit(alice.provider.storage()).unwrap();
        let honest = commit_bytes_with(&mut alice, &room, vec![]);
        alice.groups.get_mut(&room).unwrap().merge_pending_commit(&alice.provider).unwrap();
        {
            let group = bob.groups.get_mut(&room).unwrap();
            let msg = MlsMessageIn::tls_deserialize_exact(&honest).unwrap();
            let pm = msg.try_into_protocol_message().unwrap();
            let processed = group.process_message(&bob.provider, pm).unwrap();
            match processed.into_content() {
                ProcessedMessageContent::StagedCommitMessage(staged) => {
                    group.merge_staged_commit(&bob.provider, *staged).unwrap()
                }
                _ => panic!("expected a staged commit"),
            }
            assert_eq!(group.epoch().as_u64(), epoch_before + 1, "the honest commit advances the epoch");
            assert_eq!(group.members().count(), members_before);
        }
    }

    fn leaf_of(group: &MlsGroup, identity: &[u8]) -> LeafNodeIndex {
        group
            .members()
            .find(|m| m.credential.serialized_content() == identity)
            .map(|m| m.index)
            .expect("member not found")
    }

    fn has_identity(group: &MlsGroup, identity: &[u8]) -> bool {
        group.members().any(|m| m.credential.serialized_content() == identity)
    }

    /// Slice D, spec 1.7 check 3: the read-only preflight names the member
    /// and refuses a substitute, building nothing (no commit, no Welcome).
    #[test]
    fn verify_key_package_identity_is_the_1_7_check_3_preflight() {
        let alice = LatchClient::new(b"alice").unwrap();
        let bob = LatchClient::new(b"bob").unwrap();
        let mallory = LatchClient::new(b"mallory").unwrap();
        assert!(alice.verify_key_package_identity(&bob.key_package().unwrap(), b"bob"));
        assert!(!alice.verify_key_package_identity(&mallory.key_package().unwrap(), b"bob"));
        assert!(!alice.verify_key_package_identity(&bob.key_package().unwrap(), b"mallory"));
        assert!(!alice.verify_key_package_identity(b"not a key package", b"bob"));
    }

    #[test]
    fn group_rejects_a_preflight_valid_package_without_required_capabilities_and_stays_usable() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let bob = LatchClient::new(b"bob").unwrap();
        let incompatible = LatchClient::new(b"incompatible").unwrap();
        let room = b"room-required-capabilities".to_vec();
        alice.create_group(&room).unwrap();

        let package = KeyPackage::builder()
            .build(
                CIPHERSUITE,
                &incompatible.provider,
                &incompatible.signer,
                incompatible.credential.clone(),
            )
            .unwrap()
            .key_package()
            .tls_serialize_detached()
            .unwrap();
        assert!(alice.verify_key_package_identity(&package, b"incompatible"));
        let epoch = alice.groups[&room].epoch().as_u64();
        let members = alice.groups[&room].members().count();

        let error = match alice.add_member_inner(&room, &package, b"incompatible") {
            Err(error) => error,
            Ok(_) => panic!("group-level capability validation must reject the package"),
        };
        assert!(matches!(error, AddMemberError::Guest(_)));
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch);
        assert_eq!(alice.groups[&room].members().count(), members);

        let welcome = alice
            .add_member_inner(&room, &bob.key_package().unwrap(), b"bob")
            .expect("a valid package must still join after the rejection")
            .welcome;
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch + 1);
        assert_eq!(alice.groups[&room].members().count(), members + 1);
        let mut bob = bob;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.export_media_key(&room).unwrap(), bob.export_media_key(&room).unwrap());
    }

    /// R3-H1 (a): a package whose init key is all zeros, re-signed
    /// by its owner, still passes the identity preflight and
    /// `KeyPackageIn::validate` — that is the attack — but must be refused as
    /// a guest-coded rejection before `build()`: the group stays at its epoch
    /// and roster, and a valid package still joins afterwards.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_zero_init_key_package_and_stays_usable() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let bob = LatchClient::new(b"bob").unwrap();
        let mallory = LatchClient::new(b"mallory").unwrap();
        let room = b"room-r3-h1-init-key".to_vec();
        alice.create_group(&room).unwrap();

        let poisoned = mallory.zero_init_key_package_for_test().unwrap();
        // The attack precondition: the mutated package still validates and
        // names its owner.
        assert!(alice.verify_key_package_identity(&poisoned, b"mallory"));
        let epoch = alice.groups[&room].epoch().as_u64();
        let members = alice.groups[&room].members().count();

        let error = match alice.add_member_inner(&room, &poisoned, b"mallory") {
            Err(error) => error,
            Ok(_) => panic!("a zero init key must not reach build()"),
        };
        assert!(
            matches!(error, AddMemberError::Guest(_)),
            "a zero init key must be a guest-coded refusal, got {error:?}"
        );
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch);
        assert_eq!(alice.groups[&room].members().count(), members);
        assert!(!has_identity(&alice.groups[&room], b"mallory"));

        let welcome = alice
            .add_member_inner(&room, &bob.key_package().unwrap(), b"bob")
            .expect("a valid package must still join after the refusal")
            .welcome;
        let mut bob = bob;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.export_media_key(&room).unwrap(), bob.export_media_key(&room).unwrap());
    }

    /// R3-H1 (b): the same attack on the leaf's encryption key. The adding
    /// commit's Welcome never encrypts to it (OpenMLS 0.9 excludes new members
    /// from that encryption), so without the fix this Add *succeeds* and the
    /// poisoned leaf later kills the host's next commit fatally. It must be
    /// refused the same way as (a), before anything lands in the tree.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_zero_leaf_encryption_key_package_and_stays_usable() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let bob = LatchClient::new(b"bob").unwrap();
        let mallory = LatchClient::new(b"mallory").unwrap();
        let room = b"room-r3-h1-leaf-key".to_vec();
        alice.create_group(&room).unwrap();

        let poisoned = mallory.zero_leaf_encryption_key_package_for_test().unwrap();
        // Both signatures were re-made: the package still validates and names
        // its owner.
        assert!(alice.verify_key_package_identity(&poisoned, b"mallory"));
        let epoch = alice.groups[&room].epoch().as_u64();
        let members = alice.groups[&room].members().count();

        let error = match alice.add_member_inner(&room, &poisoned, b"mallory") {
            Err(error) => error,
            Ok(_) => panic!("a zero leaf encryption key must not reach the tree"),
        };
        assert!(
            matches!(error, AddMemberError::Guest(_)),
            "a zero leaf encryption key must be a guest-coded refusal, got {error:?}"
        );
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch);
        assert_eq!(alice.groups[&room].members().count(), members);
        assert!(!has_identity(&alice.groups[&room], b"mallory"));

        let welcome = alice
            .add_member_inner(&room, &bob.key_package().unwrap(), b"bob")
            .expect("a valid package must still join after the refusal")
            .welcome;
        let mut bob = bob;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.export_media_key(&room).unwrap(), bob.export_media_key(&room).unwrap());
    }

    /// R3-L2: `guest_controls_add_build_error` must keep returning `false` for
    /// `CreateCommitError::LibraryError`. `LibraryError` is OpenMLS's internal
    /// fault class; reclassifying it as guest-controlled would send genuine
    /// host-side failures down the contained rejection path. Adding
    /// `LibraryError(_)` to the match must make this test fail.
    #[cfg(feature = "test-utils")]
    #[test]
    fn guest_controls_add_build_error_rejects_library_error_r3_l2() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let empty = LatchClient::new(b"empty").unwrap();
        let room = b"room-r3-l2".to_vec();
        alice.create_group(&room).unwrap();
        // A genuine LibraryError through a public path: the group is unknown
        // to this storage, so `ensure_persistence` cannot round-trip it.
        let library_error = alice.groups[&room]
            .ensure_persistence(empty.provider.storage())
            .expect_err("a group the storage has never seen must fail persistence");
        let error = CreateCommitError::LibraryError(library_error);
        assert!(
            !guest_controls_add_build_error(&error),
            "LibraryError is a host-side fault and must stay fatal"
        );
    }

    /// PQ-01 D3(ii): `build()` rejecting an Add for a ciphersuite or version
    /// mismatch is the guest's doing. Removing the arm must make this fail.
    #[test]
    fn guest_controls_add_build_error_accepts_ciphersuite_mismatch_pq_01() {
        let error = CreateCommitError::ProposalValidationError(
            ProposalValidationError::InvalidAddProposalCiphersuiteOrVersion,
        );
        assert!(
            guest_controls_add_build_error(&error),
            "a ciphersuite or version mismatch in an Add is the guest's"
        );
    }

    /// Spec "Before implementation" item 8: with a proposal somehow present
    /// in the store, a commit from `remove_member` must not contain it.
    /// `add_member` is not separately tested natively — same commit_builder
    /// shape, verified identical by inspection (5.11 checkpoint report).
    #[test]
    fn remove_member_does_not_sweep_an_unrelated_pending_proposal_5_11() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let mut carol = LatchClient::new(b"carol").unwrap();
        let room = b"room".to_vec();

        alice.create_group(&room).unwrap();
        let w1 = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        bob.join_from_welcome(&w1).unwrap();
        let w2 = add_member_native(&mut alice, &room, &carol.key_package().unwrap());
        carol.join_from_welcome(&w2).unwrap();

        let (bob_idx, carol_idx) = {
            let group = alice.groups.get(&room).unwrap();
            (leaf_of(group, b"bob"), leaf_of(group, b"carol"))
        };

        // Seed a Remove(carol) directly into alice's local store via
        // OpenMLS's own propose API — the mechanism no LatchClient export
        // reaches, deliberately: this is what "somehow present" means.
        {
            let group = alice.groups.get_mut(&room).unwrap();
            group.propose_remove_member(&alice.provider, &alice.signer, carol_idx).unwrap();
        }

        // Named removal is bob, not carol. Before 5.11, CommitBuilder's
        // default `consume_proposal_store: true` would fold the seeded
        // Remove(carol) into this commit as a side effect.
        alice.remove_member(&room, bob_idx.u32()).unwrap();

        let group = alice.groups.get(&room).unwrap();
        assert!(!has_identity(group, b"bob"), "the named removal must still take effect");
        assert!(has_identity(group, b"carol"), "an unrelated queued proposal must not be swept in (5.11)");
    }

    /// Ruling k: a frozen room's survivor removes the departed host and the
    /// departed admin together, in one commit.
    #[test]
    fn remove_members_removes_every_named_leaf_in_one_commit() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let mut carol = LatchClient::new(b"carol").unwrap();
        let room = b"room".to_vec();

        alice.create_group(&room).unwrap();
        let w1 = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        bob.join_from_welcome(&w1).unwrap();
        let w2 = add_member_native(&mut alice, &room, &carol.key_package().unwrap());
        carol.join_from_welcome(&w2).unwrap();

        let (bob_idx, carol_idx, before) = {
            let group = alice.groups.get(&room).unwrap();
            (leaf_of(group, b"bob").u32(), leaf_of(group, b"carol").u32(), group.epoch().as_u64())
        };

        alice.remove_members(&room, &[bob_idx, carol_idx]).unwrap();

        {
            let group = alice.groups.get(&room).unwrap();
            assert!(!has_identity(group, b"bob"), "the first named leaf is removed");
            assert!(!has_identity(group, b"carol"), "the second named leaf is removed");
            assert!(has_identity(group, b"alice"));
            assert_eq!(group.epoch().as_u64(), before + 1, "one commit, one epoch");
        }
    }

    /// Receiver side of `process_message`'s StagedCommit arm (lib.rs:594),
    /// replicated natively: stage the commit, resolve its proposal queue,
    /// return the breakdown without merging. This is the only way to inspect
    /// `ProposalsInfo` natively, since `process_message` returns JsValue.
    fn stage_and_inspect(client: &mut LatchClient, group_id: &[u8], message: &[u8]) -> ProposalsInfo {
        let group = client.groups.get_mut(group_id).unwrap();
        let msg = MlsMessageIn::tls_deserialize_exact(message).unwrap();
        let pm = msg.try_into_protocol_message().unwrap();
        let processed = group.process_message(&client.provider, pm).unwrap();
        match processed.into_content() {
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                resolve_proposals(group, &staged).unwrap()
            }
            _ => panic!("expected a staged commit"),
        }
    }

    /// Spec 3.7: two facts the receiver-side handoff rule depends on.
    ///
    /// First, OpenMLS refuses to create or stage a commit carrying more than
    /// one GroupContextExtensions proposal (TooManyGCEProposals), so receiver
    /// policy never has to disambiguate a last-wins decode.
    ///
    /// Second, a handoff bundled with the eviction of its proposed host must
    /// surface both the decoded handoff target and the removal together, so
    /// policy can reject a commit that would leave `latch_host` pointing at a
    /// dead leaf.
    #[test]
    fn handoff_inputs_are_exposed_to_policy_3_7() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();

        // Phase A: two GroupContextExtensions proposals in one commit. OpenMLS
        // refuses to construct this shape (TooManyGCEProposals), and applies the
        // same proposal validation when *processing* an inbound commit, so no
        // OpenMLS peer ever stages one. That is why the JS policy gate has no
        // count rule beyond a defensive `> 1` refusal: the ambiguous shape is
        // unreachable, and correctness must not depend on counting.
        let room = b"room-37a".to_vec();
        alice.create_group(&room).unwrap();
        let w1 = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        bob.join_from_welcome(&w1).unwrap();
        let bob_key = {
            let group = alice.groups.get(&room).unwrap();
            group
                .members()
                .find(|m| m.credential.serialized_content() == b"bob")
                .unwrap()
                .signature_key
                .clone()
        };
        let build_result = {
            let group = alice.groups.get_mut(&room).unwrap();
            let ext_bob = with_latch_host(group.extensions(), &bob_key, b"bob").unwrap();
            let ext_other = with_latch_host(group.extensions(), b"nobody", b"nobody").unwrap();
            group
                .commit_builder()
                .consume_proposal_store(false)
                .propose_group_context_extensions(ext_bob)
                .unwrap()
                .propose_group_context_extensions(ext_other)
                .unwrap()
                .load_psks(alice.provider.storage())
                .unwrap()
                .build(alice.provider.rand(), alice.provider.crypto(), &alice.signer, |_| true)
        };
        match build_result {
            Ok(_) => panic!("OpenMLS built a commit carrying two GroupContextExtensions proposals"),
            Err(e) => assert!(
                format!("{e:?}").contains("TooManyGCEProposals"),
                "the refusal is specifically the GCE-uniqueness rule, got {e:?}"
            ),
        }

        // Phase B: a handoff to bob bundled with the removal of bob.
        let room = b"room-37b".to_vec();
        alice.create_group(&room).unwrap();
        let w1 = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        bob.join_from_welcome(&w1).unwrap();
        let (bob_idx, bob_key) = {
            let group = alice.groups.get(&room).unwrap();
            let m = group
                .members()
                .find(|m| m.credential.serialized_content() == b"bob")
                .unwrap();
            (m.index, m.signature_key.clone())
        };
        let commit_bytes = {
            let group = alice.groups.get_mut(&room).unwrap();
            let ext_bob = with_latch_host(group.extensions(), &bob_key, b"bob").unwrap();
            let bundle = group
                .commit_builder()
                .consume_proposal_store(false)
                .propose_removals([bob_idx])
                .propose_group_context_extensions(ext_bob)
                .unwrap()
                .load_psks(alice.provider.storage())
                .unwrap()
                .build(alice.provider.rand(), alice.provider.crypto(), &alice.signer, |_| true)
                .unwrap()
                .stage_commit(&alice.provider)
                .unwrap();
            let (commit, _, _) = bundle.into_contents();
            group.merge_pending_commit(&alice.provider).unwrap();
            commit.to_bytes().unwrap()
        };
        let proposals = stage_and_inspect(&mut bob, &room, &commit_bytes);
        assert_eq!(proposals.group_context_extensions_count, 1);
        let proposed = proposals
            .group_context_extensions
            .expect("the proposed latch_host decodes from a bundled commit too");
        assert_eq!(proposed.signature_key, bob_key);
        assert_eq!(
            proposals.remove,
            vec![bob_idx.u32()],
            "the eviction of the proposed host is visible in the same staged commit"
        );
    }

    /// PQ-01 test 1: groups, packages and joiners all use the hybrid suite.
    #[test]
    fn groups_and_packages_use_the_hybrid_pq_suite() {
        assert_eq!(CIPHERSUITE, Ciphersuite::MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519);
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let room = b"room-pq-01-suite".to_vec();
        alice.create_group(&room).unwrap();
        let kp = bob.key_package().unwrap();
        let kp_in = KeyPackageIn::tls_deserialize_exact(&kp).unwrap();
        let validated = kp_in.validate(alice.provider.crypto(), ProtocolVersion::Mls10).unwrap();
        assert_eq!(validated.ciphersuite(), CIPHERSUITE);
        let welcome = alice.add_member_inner(&room, &kp, b"bob").unwrap().welcome;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.groups[&room].ciphersuite(), CIPHERSUITE);
        assert_eq!(bob.groups[&room].ciphersuite(), CIPHERSUITE);
        assert_eq!(alice.export_media_key(&room).unwrap(), bob.export_media_key(&room).unwrap());
    }

    /// Refusal and recovery shared by the PQ-01 tests: the poisoned package
    /// is a guest-coded refusal, the group is unchanged, and a valid package
    /// still joins.
    #[cfg(feature = "test-utils")]
    fn assert_refused_and_usable(poisoned: &[u8], room: &[u8]) {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        alice.create_group(room).unwrap();
        let epoch = alice.groups[room].epoch().as_u64();
        let members = alice.groups[room].members().count();
        match alice.add_member_inner(room, poisoned, b"mallory") {
            Err(AddMemberError::Guest(_)) => {}
            Err(error) => panic!("expected a guest-coded refusal, got {error:?}"),
            Ok(_) => panic!("the package must be refused before build()"),
        }
        assert_eq!(alice.groups[room].epoch().as_u64(), epoch);
        assert_eq!(alice.groups[room].members().count(), members);
        let welcome = alice.add_member_inner(room, &bob.key_package().unwrap(), b"bob").unwrap().welcome;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.export_media_key(room).unwrap(), bob.export_media_key(room).unwrap());
    }

    /// PQ-01 / R3-H1 under X-Wing: a zero X25519 half alone is refused, even
    /// though the ML-KEM half is a real key and the whole-key seal succeeds.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_zero_x25519_half_of_the_init_key() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        let poisoned = mallory.init_key_zeroed_for_test(XWING_MLKEM_KEY_LEN..XWING_MLKEM_KEY_LEN + 32).unwrap();
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&poisoned, b"mallory"));
        assert_refused_and_usable(&poisoned, b"room-pq-01-x25519-half");
    }

    /// PQ-01: an all-zero ML-KEM `t` (anyone could read what is encapsulated
    /// to it) is refused even though the X25519 half is a real key.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_zero_mlkem_half_of_the_init_key() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        let poisoned = mallory.init_key_zeroed_for_test(0..MLKEM768_T_LEN).unwrap();
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&poisoned, b"mallory"));
        assert_refused_and_usable(&poisoned, b"room-pq-01-mlkem-half");
    }

    /// PQ-01 D3(ii): the refusal of a wrong-suite package is named: it comes
    /// from the explicit suite check (message names both suites), not from a
    /// later trial seal, and the group is unchanged and usable afterwards.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_classical_suite_package_by_name_and_stays_usable() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let stale = LatchClient::new(b"mallory").unwrap();
        let classical = stale.classical_key_package_for_test().unwrap();
        let room = b"room-pq-01-d3ii".to_vec();
        alice.create_group(&room).unwrap();
        let epoch = alice.groups[&room].epoch().as_u64();
        let members = alice.groups[&room].members().count();

        match alice.add_member_inner(&room, &classical, b"mallory") {
            Err(AddMemberError::Guest(message)) => {
                let expected = format!(
                    "key package ciphersuite {:?} does not match the group's ciphersuite {:?}",
                    Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519,
                    CIPHERSUITE
                );
                assert_eq!(message, expected);
            }
            Err(error) => panic!("expected a guest-coded refusal, got {error:?}"),
            Ok(_) => panic!("a classical package must be refused"),
        }
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch);
        assert_eq!(alice.groups[&room].members().count(), members);
        let welcome = alice.add_member_inner(&room, &bob.key_package().unwrap(), b"bob").unwrap().welcome;
        bob.join_from_welcome(&welcome).unwrap();
        assert_eq!(alice.export_media_key(&room).unwrap(), bob.export_media_key(&room).unwrap());
    }

    /// PQ-01 test 3: a stale tab's classical package validates and names its
    /// owner, but a hybrid group refuses it as the guest's, unchanged.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_classical_suite_package_as_the_guests() {
        let stale = LatchClient::new(b"mallory").unwrap();
        let classical = stale.classical_key_package_for_test().unwrap();
        assert_refused_and_usable(&classical, b"room-pq-01-classical");
    }

    /// PQ-01 M-PQ-2: a hybrid-suite package from `client` whose init key is
    /// `edit` applied to its real key, re-signed by `client`. Mutants of the
    /// X-Wing trial are told apart only by what the edited key looks like.
    #[cfg(feature = "test-utils")]
    fn package_with_init_key(client: &LatchClient, edit: impl FnOnce(&mut Vec<u8>)) -> Vec<u8> {
        let mut package = client.franken_key_package_for_test().unwrap();
        let mut key = package.payload.init_key.as_slice().to_vec();
        assert_eq!(key.len(), XWING_MLKEM_KEY_LEN + 32, "a real X-Wing key is 1216 bytes");
        edit(&mut key);
        package.payload.init_key = key.into();
        package.resign_only_key_package(&client.signer);
        package.tls_serialize_detached().unwrap()
    }

    /// Same for the leaf's encryption key; the leaf and the package are both
    /// re-signed so the package still validates.
    #[cfg(feature = "test-utils")]
    fn package_with_leaf_encryption_key(client: &LatchClient, edit: impl FnOnce(&mut Vec<u8>)) -> Vec<u8> {
        let mut package = client.franken_key_package_for_test().unwrap();
        let mut key = package.payload.leaf_node.payload.encryption_key.as_slice().to_vec();
        assert_eq!(key.len(), XWING_MLKEM_KEY_LEN + 32, "a real X-Wing key is 1216 bytes");
        edit(&mut key);
        package.payload.leaf_node.payload.encryption_key = key.into();
        package.resign(&client.signer);
        package.tls_serialize_detached().unwrap()
    }

    /// PQ-01 M-PQ-2 (a): an init key shorter than the 1184-byte ML-KEM half
    /// is refused as the guest's (the whole-key seal refuses any key that is
    /// not 1216 bytes), the epoch does not move and a good member still joins.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_short_init_key_and_stays_usable() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        for len in [0usize, 100, XWING_MLKEM_KEY_LEN - 1] {
            let poisoned = package_with_init_key(&mallory, |key| key.truncate(len));
            assert!(
                LatchClient::new(b"alice").unwrap().verify_key_package_identity(&poisoned, b"mallory"),
                "the short-key package still validates and names its owner (len {len})"
            );
            assert_refused_and_usable(&poisoned, b"room-pq-01-short-init-key");
        }
    }

    /// PQ-01 M-PQ-2 (a), leaf side: the same refusal for a short leaf
    /// encryption key, which an Add would otherwise leave in the tree.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_short_leaf_encryption_key_and_stays_usable() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        for len in [0usize, 100, XWING_MLKEM_KEY_LEN - 1] {
            let poisoned = package_with_leaf_encryption_key(&mallory, |key| key.truncate(len));
            assert!(
                LatchClient::new(b"alice").unwrap().verify_key_package_identity(&poisoned, b"mallory"),
                "the short-key package still validates and names its owner (len {len})"
            );
            assert_refused_and_usable(&poisoned, b"room-pq-01-short-leaf-key");
        }
    }

    /// PQ-01 M-PQ-2 (b1): `t` all zero with a non-zero `rho` and a real
    /// X25519 half is refused as the guest's, on the init key and on the leaf
    /// encryption key.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_an_all_zero_t_with_nonzero_rho() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        let zero_t = |key: &mut Vec<u8>| {
            key[..MLKEM768_T_LEN].fill(0);
            assert!(
                key[MLKEM768_T_LEN..XWING_MLKEM_KEY_LEN].iter().any(|b| *b != 0),
                "rho must stay non-zero"
            );
            assert!(key[XWING_MLKEM_KEY_LEN..].iter().any(|b| *b != 0), "the X25519 half must stay real");
        };
        let init = package_with_init_key(&mallory, zero_t);
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&init, b"mallory"));
        assert_refused_and_usable(&init, b"room-pq-01-zero-t-init");
        let leaf = package_with_leaf_encryption_key(&mallory, zero_t);
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&leaf, b"mallory"));
        assert_refused_and_usable(&leaf, b"room-pq-01-zero-t-leaf");
    }

    /// PQ-01 M-PQ-2 (b2): only the all-zero check on the whole of `t` is
    /// refused. A key whose first 32 `t` bytes are zero (coefficients 0, all
    /// below 3329) with the rest of `t`, `rho` and the X25519 half real is a
    /// valid ML-KEM key and must be ACCEPTED: the add lands and moves the epoch.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_accepts_a_t_that_is_only_partly_zero() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let room = b"room-pq-01-partly-zero-t".to_vec();
        alice.create_group(&room).unwrap();
        let partly_zero = package_with_init_key(&mallory, |key| {
            key[..32].fill(0);
            assert!(
                key[32..MLKEM768_T_LEN].iter().any(|b| *b != 0),
                "a later t byte must stay non-zero"
            );
        });
        assert!(alice.verify_key_package_identity(&partly_zero, b"mallory"));
        let epoch = alice.groups[&room].epoch().as_u64();
        let members = alice.groups[&room].members().count();

        match alice.add_member_inner(&room, &partly_zero, b"mallory") {
            Ok(_) => {}
            Err(error) => panic!("a valid key with a partly zero t must be accepted, got {error:?}"),
        }
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch + 1);
        assert_eq!(alice.groups[&room].members().count(), members + 1);
        assert!(has_identity(&alice.groups[&room], b"mallory"));
    }

    /// PQ-01 M-PQ-2 (c): a non-zero `t` with a 12-bit coefficient >= 3329 is
    /// not a valid ML-KEM-768 key (FIPS 203 §7.2 modulus check, run by ml-kem).
    /// With a real `rho` and X25519 half it is refused as the guest's, on the
    /// init key and on the leaf encryption key; the epoch does not move.
    #[cfg(feature = "test-utils")]
    #[test]
    fn add_member_refuses_a_t_with_an_out_of_range_coefficient() {
        let mallory = LatchClient::new(b"mallory").unwrap();
        let ones_t = |key: &mut Vec<u8>| {
            key[..MLKEM768_T_LEN].fill(0xFF);
            assert!(key[..MLKEM768_T_LEN].iter().any(|b| *b != 0), "t is non-zero");
        };
        let init = package_with_init_key(&mallory, ones_t);
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&init, b"mallory"));
        assert_refused_and_usable(&init, b"room-pq-01-big-t-init");
        let leaf = package_with_leaf_encryption_key(&mallory, ones_t);
        assert!(LatchClient::new(b"alice").unwrap().verify_key_package_identity(&leaf, b"mallory"));
        assert_refused_and_usable(&leaf, b"room-pq-01-big-t-leaf");
    }

    /// P-0a M1 (C2): a REAL OpenMLS group built by this crate's own `LatchClient` at the
    /// pinned suite 0x004F. Derives the media v2 exporter context C from the group's own
    /// GroupContext bytes (suite read from the group, not a constant) and the 32-byte sender
    /// root R = MLS-Exporter("latch-media-sender-v2", C, 32), using only what the crate
    /// already exposes to tests (no new export). With LATCH_WRITE_REAL_GROUP_VECTOR=1 it
    /// writes the fixture (random keys, so it is emitted once and then frozen); without it the
    /// test checks the live derivation and, when the frozen fixture exists, its structure.
    /// M2's `sender_key` tests (below) use the frozen R for K-from-R.
    #[cfg(feature = "test-utils")]
    #[test]
    fn media_v2_real_group_vector_at_suite_004f() {
        const SENDER_LABEL: &str = "latch-media-sender-v2";
        let gid: &[u8] = b"p0-real-group";
        let mut alice = LatchClient::new(b"alice").unwrap();
        let bob = LatchClient::new(b"bob").unwrap();
        alice.create_group(gid).unwrap();
        let _welcome = add_member_native(&mut alice, gid, &bob.key_package().unwrap());
        let group = alice.groups.get(gid).unwrap();

        // The suite is read from the group and must be Latch's pinned one.
        let suite = u16::from(group.ciphersuite());
        assert_eq!(suite, 0x004F);
        let epoch = group.epoch().as_u64();
        assert_eq!(epoch, 1);
        let leaf = group.own_leaf_index().u32();
        let gc = group.export_group_context().tls_serialize_detached().unwrap();
        assert_eq!(&gc[..4], &[0x00, 0x01, 0x00, 0x4F], "GroupContext: version 1, suite 0x004F");
        let context_hash = alice.provider.crypto().hash(HashType::Sha2_256, &gc).unwrap();
        assert_eq!(context_hash.len(), 32);

        let context_for = |leaf: u32| {
            let mut c = b"LMC2".to_vec();
            c.extend_from_slice(&suite.to_be_bytes());
            c.extend_from_slice(&epoch.to_be_bytes());
            c.extend_from_slice(&leaf.to_be_bytes());
            c.extend_from_slice(&(gid.len() as u16).to_be_bytes());
            c.extend_from_slice(gid);
            c.extend_from_slice(&context_hash);
            c
        };
        let context = context_for(leaf);
        assert_eq!(context.len(), 52 + gid.len());
        // F-M1-2: C carries the group's own suite, not a constant.
        assert_eq!(&context[4..6], &gc[2..4], "C suite bytes equal the GroupContext suite bytes");
        let root = group
            .export_secret(alice.provider.crypto(), SENDER_LABEL, &context, 32)
            .unwrap();
        assert_eq!(root.len(), 32);
        let again = group
            .export_secret(alice.provider.crypto(), SENDER_LABEL, &context, 32)
            .unwrap();
        assert_eq!(root, again, "exporter is deterministic for a fixed epoch and context");
        let other_leaf = group
            .export_secret(alice.provider.crypto(), SENDER_LABEL, &context_for(leaf + 1), 32)
            .unwrap();
        assert_ne!(root, other_leaf, "the leaf in C separates roots");

        let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/evidence/p0-simulcast-spike/media-v2-real-group.json");
        if std::env::var("LATCH_WRITE_REAL_GROUP_VECTOR").as_deref() == Ok("1") {
            let json = format!(
                "{{\n  \"notice\": \"Real OpenMLS group built by mls-wasm LatchClient (test-utils); \
public test material only, discarded keys.\",\n  \"sender_label\": \"{SENDER_LABEL}\",\n  \
\"mls_suite_hex\": \"{suite:04x}\",\n  \"group_id_hex\": \"{}\",\n  \"epoch_decimal\": \"{epoch}\",\n  \
\"leaf\": {leaf},\n  \"group_context_tls_hex\": \"{}\",\n  \"context_hash_hex\": \"{}\",\n  \
\"exporter_context_hex\": \"{}\",\n  \"sender_root_hex\": \"{}\"\n}}\n",
                hex(gid), hex(&gc), hex(&context_hash), hex(&context), hex(&root)
            );
            std::fs::write(&path, json).unwrap();
        } else {
            // F-M1-1: a missing or unreadable fixture FAILS the test (never `if let Ok`).
            let frozen = std::fs::read_to_string(&path)
                .expect("frozen real-group fixture must exist and be readable");
            // Structural check of the frozen fixture (it cannot be re-derived: keys were random).
            assert!(frozen.contains("\"mls_suite_hex\": \"004f\""));
            assert!(frozen.contains(&format!("\"sender_label\": \"{SENDER_LABEL}\"")));
            let field = |name: &str| {
                let key = format!("\"{name}\": \"");
                let start = frozen.find(&key).unwrap() + key.len();
                frozen[start..start + frozen[start..].find('"').unwrap()].to_string()
            };
            let frozen_gc: Vec<u8> = (0..field("group_context_tls_hex").len() / 2)
                .map(|i| u8::from_str_radix(&field("group_context_tls_hex")[2 * i..2 * i + 2], 16).unwrap())
                .collect();
            assert_eq!(&frozen_gc[..4], &[0x00, 0x01, 0x00, 0x4F]);
            let frozen_hash = alice.provider.crypto().hash(HashType::Sha2_256, &frozen_gc).unwrap();
            assert_eq!(hex(&frozen_hash), field("context_hash_hex"));
            assert_eq!(field("exporter_context_hex").len(), 2 * (52 + field("group_id_hex").len() / 2));
            // F-M1-2, frozen branch: the frozen C carries the frozen GroupContext's suite bytes.
            assert_eq!(&field("exporter_context_hex")[8..12], &field("group_context_tls_hex")[4..8]);
            assert_eq!(field("sender_root_hex").len(), 64);
        }
    }

    // ------------------------------------------------------------------
    // P-0a M2: media v2 key schedule (F2 3.1, 3.2, 3.8), capability 0xFF02
    // (C1) and the suite rule (contract 1). Every test asserts the
    // consequence (epoch unmoved, no commit/Welcome, no key issued).
    // ------------------------------------------------------------------

    fn hexs(b: &[u8]) -> String {
        b.iter().map(|x| format!("{x:02x}")).collect()
    }

    fn unhex(s: &str) -> Vec<u8> {
        (0..s.len() / 2).map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).unwrap()).collect()
    }

    /// RFC 5869 HKDF-SHA256 built only from HMAC, independent of the provider's
    /// `hkdf_extract`/`hkdf_expand` that production uses.
    fn ref_hkdf(crypto: &impl OpenMlsCrypto, ikm: &[u8], salt: &[u8], info: &[u8], len: usize) -> Vec<u8> {
        let prk = crypto.hmac(HashType::Sha2_256, salt, ikm).unwrap();
        let mut okm: Vec<u8> = Vec::new();
        let mut t: Vec<u8> = Vec::new();
        let mut i = 1u8;
        while okm.len() < len {
            let mut m = t.clone();
            m.extend_from_slice(info);
            m.push(i);
            t = crypto.hmac(HashType::Sha2_256, prk.as_slice(), &m).unwrap().as_slice().to_vec();
            okm.extend_from_slice(&t);
            i += 1;
        }
        okm.truncate(len);
        okm
    }

    /// C per contract 1, built from raw GroupContext bytes: the suite comes from
    /// the GroupContext's own bytes `gc[2..4]`, not from a constant or the group.
    fn ref_context(gc: &[u8], epoch: u64, leaf: u32, gid: &[u8], context_hash: &[u8]) -> Vec<u8> {
        let mut c = b"LMC2".to_vec();
        c.extend_from_slice(&gc[2..4]);
        c.extend_from_slice(&epoch.to_be_bytes());
        c.extend_from_slice(&leaf.to_be_bytes());
        c.extend_from_slice(&(gid.len() as u16).to_be_bytes());
        c.extend_from_slice(gid);
        c.extend_from_slice(context_hash);
        c
    }

    fn ref_worker_info(serial: u32, suite: u8) -> Vec<u8> {
        let mut info = b"LMW2".to_vec();
        info.extend_from_slice(&serial.to_be_bytes());
        info.push(suite);
        info
    }

    /// Independent sender root R for `leaf` at the group's committed epoch.
    fn ref_root(client: &LatchClient, gid: &[u8], leaf: u32) -> Vec<u8> {
        let group = client.groups.get(gid).unwrap();
        let gc = group.public_group().group_context().tls_serialize_detached().unwrap();
        let hash = client.provider.crypto().hash(HashType::Sha2_256, &gc).unwrap();
        let c = ref_context(&gc, group.epoch().as_u64(), leaf, gid, &hash);
        group.export_secret(client.provider.crypto(), "latch-media-sender-v2", &c, 32).unwrap()
    }

    fn ref_key(client: &LatchClient, gid: &[u8], leaf: u32, serial: u32, suite: u8) -> Vec<u8> {
        let r = ref_root(client, gid, leaf);
        ref_hkdf(client.provider.crypto(), &r, &[0u8; 32], &ref_worker_info(serial, suite), 16)
    }

    fn host_ext(client: &LatchClient) -> Extension {
        Extension::Unknown(
            LATCH_HOST_EXTENSION_TYPE,
            UnknownExtension(encode_latch_host(
                &client.signer.to_public_vec(),
                client.credential.credential.serialized_content(),
            )),
        )
    }

    fn host_ext_raw() -> Extension {
        Extension::Unknown(LATCH_HOST_EXTENSION_TYPE, UnknownExtension(vec![0x01]))
    }

    fn rc_ext(types: &[u16]) -> Extension {
        let types: Vec<ExtensionType> = types.iter().map(|t| ExtensionType::Unknown(*t)).collect();
        Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(&types, &[], &[]))
    }

    fn media_ext(body: &[u8]) -> Extension {
        Extension::Unknown(LATCH_MEDIA_EXTENSION_TYPE, UnknownExtension(body.to_vec()))
    }

    fn create_group_with_extensions(client: &mut LatchClient, gid: &[u8], exts: Vec<Extension>) {
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(CIPHERSUITE)
            .use_ratchet_tree_extension(true)
            .capabilities(latch_capabilities())
            .with_group_context_extensions(Extensions::from_vec(exts).unwrap())
            .build();
        let group = MlsGroup::new_with_group_id(
            &client.provider,
            &client.signer,
            &config,
            GroupId::from_slice(gid),
            client.credential.clone(),
        )
        .unwrap();
        client.groups.insert(gid.to_vec(), group);
    }

    /// A pre-v2 group exactly as `create_group` made it before M2: latch_host and a
    /// RequiredCapabilities listing only 0xFF01.
    fn create_v1_group(client: &mut LatchClient, gid: &[u8]) {
        let exts = vec![host_ext(client), rc_ext(&[LATCH_HOST_EXTENSION_TYPE])];
        create_group_with_extensions(client, gid, exts);
    }

    /// A package with 0xFF01 but without 0xFF02 in its capabilities (a pre-v2 tab).
    fn v1_key_package(client: &LatchClient) -> Vec<u8> {
        let caps = Capabilities::new(
            Some(&[ProtocolVersion::Mls10]),
            Some(&[CIPHERSUITE]),
            Some(&[ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE)]),
            None,
            Some(&[CredentialType::Basic]),
        );
        KeyPackage::builder()
            .leaf_node_capabilities(caps)
            .build(CIPHERSUITE, &client.provider, &client.signer, client.credential.clone())
            .unwrap()
            .key_package()
            .tls_serialize_detached()
            .unwrap()
    }

    /// The pre-M2 join path, with no media profile check: only for building v1
    /// members to attack.
    fn join_unchecked(client: &mut LatchClient, welcome_bytes: &[u8]) -> Vec<u8> {
        let msg = MlsMessageIn::tls_deserialize_exact(welcome_bytes).unwrap();
        let welcome = match msg.extract() {
            MlsMessageBodyIn::Welcome(w) => w,
            _ => panic!("not a Welcome"),
        };
        let config = MlsGroupJoinConfig::builder().use_ratchet_tree_extension(true).build();
        let group = StagedWelcome::new_from_welcome(&client.provider, &config, welcome, None)
            .unwrap()
            .into_group(&client.provider)
            .unwrap();
        let gid = group.group_id().as_slice().to_vec();
        client.groups.insert(gid.clone(), group);
        gid
    }

    /// A v2 room with alice (leaf 0) and bob (leaf 1).
    fn v2_pair(room: &[u8]) -> (LatchClient, LatchClient) {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        alice.create_group(room).unwrap();
        let w = alice.add_member_inner(room, &bob.key_package().unwrap(), b"bob").unwrap().welcome;
        bob.join_from_welcome_inner(&w).unwrap();
        (alice, bob)
    }

    fn gce_commit_bytes(alice: &mut LatchClient, gid: &[u8], exts: Vec<Extension>) -> Vec<u8> {
        let group = alice.groups.get_mut(gid).unwrap();
        let bundle = group
            .commit_builder()
            .consume_proposal_store(false)
            .propose_group_context_extensions(Extensions::from_vec(exts).unwrap())
            .unwrap()
            .load_psks(alice.provider.storage())
            .unwrap()
            .build(alice.provider.rand(), alice.provider.crypto(), &alice.signer, |_| true)
            .unwrap()
            .stage_commit(&alice.provider)
            .unwrap();
        let (commit, _, _) = bundle.into_contents();
        group.merge_pending_commit(&alice.provider).unwrap();
        commit.to_bytes().unwrap()
    }

    fn current_exts(client: &LatchClient, gid: &[u8]) -> Vec<Extension> {
        client.groups[gid].extensions().iter().cloned().collect()
    }

    /// Receiver side of `process_message`'s StagedCommit arm, native: process the
    /// message, then hand the staged commit to the same `stage_remote_commit`
    /// the arm calls.
    fn native_stage(client: &mut LatchClient, gid: &[u8], message: &[u8]) -> Result<(), String> {
        let group = client.groups.get_mut(gid).unwrap();
        let msg = MlsMessageIn::tls_deserialize_exact(message).unwrap();
        let pm = msg.try_into_protocol_message().unwrap();
        let processed = group.process_message(&client.provider, pm).unwrap();
        match processed.into_content() {
            ProcessedMessageContent::StagedCommitMessage(staged) => client.stage_remote_commit(gid, *staged),
            _ => panic!("expected a staged commit"),
        }
    }

    // ---- RFC 5869 reference check, so `ref_hkdf` can be trusted ----

    #[test]
    fn ref_hkdf_matches_rfc_5869_a1() {
        let crypto = OpenMlsRustCrypto::default();
        let okm = ref_hkdf(
            crypto.crypto(),
            &[0x0b; 22],
            &unhex("000102030405060708090a0b0c"),
            &unhex("f0f1f2f3f4f5f6f7f8f9"),
            42,
        );
        assert_eq!(
            hexs(&okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"
        );
    }

    // ---- C1 (b): the validator and create ----

    #[test]
    fn c1b_validator_accepts_exactly_body_02_01_with_required_capability() {
        let ok = vec![host_ext_raw(), media_ext(&[0x02, 0x01]), rc_ext(&[0xFF01, 0xFF02])];
        assert!(validate_media_profile(ok.iter()).is_ok());
        for bad_body in [&[0x02u8, 0x02][..], &[0x03, 0x01], &[0x02, 0x01, 0x00], &[0x02], &[], &[0x01, 0x01]] {
            let exts = vec![host_ext_raw(), media_ext(bad_body), rc_ext(&[0xFF01, 0xFF02])];
            assert!(validate_media_profile(exts.iter()).is_err(), "body {bad_body:02x?} must be refused");
        }
    }

    #[test]
    fn c1b_validator_refuses_missing_extension_missing_required_capability_and_duplicate() {
        // 0xFF02 absent (a v1 shape).
        let v1 = vec![host_ext_raw(), rc_ext(&[0xFF01])];
        assert!(validate_media_profile(v1.iter()).is_err());
        // 0xFF02 present with the right body but not in RequiredCapabilities.
        let no_rc = vec![host_ext_raw(), media_ext(&[0x02, 0x01]), rc_ext(&[0xFF01])];
        assert!(validate_media_profile(no_rc.iter()).is_err());
        // No RequiredCapabilities at all.
        let none = vec![host_ext_raw(), media_ext(&[0x02, 0x01])];
        assert!(validate_media_profile(none.iter()).is_err());
        // Duplicate 0xFF02, both with the valid body.
        let dup = vec![host_ext_raw(), media_ext(&[0x02, 0x01]), media_ext(&[0x02, 0x01]), rc_ext(&[0xFF01, 0xFF02])];
        assert!(validate_media_profile(dup.iter()).is_err(), "a duplicate 0xFF02 fails closed");
        // OpenMLS itself refuses to build such a set: the validator is the second layer.
        assert!(Extensions::<GroupContext>::from_vec(dup).is_err());
    }

    #[test]
    fn c1b_create_group_carries_exact_body_02_01_and_lists_0xff02_in_required_capabilities() {
        let mut alice = LatchClient::new(b"alice").unwrap();
        let room = b"room-c1b-create".to_vec();
        alice.create_group(&room).unwrap();
        let group = &alice.groups[&room];
        assert_eq!(group.extensions().unknown(0xFF02).expect("0xFF02 in GroupContext").0, vec![0x02, 0x01]);
        let rc = group.extensions().required_capabilities().expect("RequiredCapabilities");
        assert!(rc.extension_types().contains(&ExtensionType::Unknown(0xFF02)));
        assert!(rc.extension_types().contains(&ExtensionType::Unknown(0xFF01)), "0xFF01 is preserved");
        assert!(group.extensions().unknown(0xFF01).is_some(), "latch_host is preserved");
        assert!(validate_media_profile(group.extensions().iter()).is_ok());
        // Every Latch key package advertises 0xFF02 in its signed capabilities.
        let kp = KeyPackageIn::tls_deserialize_exact(&alice.key_package().unwrap())
            .unwrap()
            .validate(alice.provider.crypto(), ProtocolVersion::Mls10)
            .unwrap();
        assert!(kp.leaf_node().capabilities().extensions().contains(&ExtensionType::Unknown(0xFF02)));
    }

    #[test]
    fn c1b_join_refuses_a_welcome_without_0xff02_and_adds_no_group() {
        let room = b"room-c1b-join-v1".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        create_v1_group(&mut alice, &room);
        let w = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        let error = bob.join_from_welcome_inner(&w).expect_err("a v1 Welcome must be refused");
        assert!(error.contains("0xFF02"), "refusal names the media profile: {error}");
        assert!(!bob.has_group(&room), "no group state exists after the refusal");
        assert!(bob.groups.is_empty());
    }

    #[test]
    fn c1b_join_refuses_a_welcome_whose_0xff02_body_is_not_02_01() {
        let room = b"room-c1b-join-body".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let exts = vec![host_ext(&alice), media_ext(&[0x02, 0x02]), rc_ext(&[0xFF01, 0xFF02])];
        create_group_with_extensions(&mut alice, &room, exts);
        let w = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        let error = bob.join_from_welcome_inner(&w).expect_err("a wrong-body Welcome must be refused");
        assert!(error.contains("0xFF02"), "{error}");
        assert!(bob.groups.is_empty());
    }

    #[test]
    fn c1b_join_accepts_a_v2_welcome() {
        let room = b"room-c1b-join-ok".to_vec();
        let (alice, bob) = v2_pair(&room);
        assert!(bob.has_group(&room));
        assert_eq!(alice.groups[&room].epoch(), bob.groups[&room].epoch());
    }

    // ---- C1 (a): add_member refuses a package without 0xFF02 ----

    #[test]
    fn c1a_add_member_refuses_a_package_without_0xff02_before_any_commit_or_welcome() {
        let room = b"room-c1a".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        let old_tab = LatchClient::new(b"old-tab").unwrap();
        alice.create_group(&room).unwrap();
        let epoch = alice.groups[&room].epoch();
        let members = alice.groups[&room].members().count();
        for (name, package) in [
            ("0xFF01 only", v1_key_package(&old_tab)),
            ("no capabilities", {
                let bundle = KeyPackage::builder()
                    .build(CIPHERSUITE, &old_tab.provider, &old_tab.signer, old_tab.credential.clone())
                    .unwrap();
                bundle.key_package().tls_serialize_detached().unwrap()
            }),
        ] {
            assert!(alice.verify_key_package_identity(&package, b"old-tab"), "{name}: preflight passes");
            let error = alice.add_member_inner(&room, &package, b"old-tab").err().expect(name);
            match error {
                AddMemberError::Guest(message) => {
                    assert!(message.contains("0xFF02"), "{name}: our own check refused it, got: {message}")
                }
                AddMemberError::Fatal(m) => panic!("{name}: must be guest-coded, got Fatal({m})"),
            }
            assert_eq!(alice.groups[&room].epoch(), epoch, "{name}: epoch unmoved");
            assert_eq!(alice.groups[&room].members().count(), members, "{name}: roster unchanged");
            assert!(alice.groups[&room].pending_commit().is_none(), "{name}: no commit was built");
        }
        // The prefix a host surfaces to JS is the existing one.
        let js_message = match alice.add_member_inner(&room, &v1_key_package(&old_tab), b"old-tab") {
            Err(AddMemberError::Guest(m)) => format!("{GUEST_KEY_PACKAGE_REJECTION_PREFIX} {m}"),
            _ => panic!("expected guest refusal"),
        };
        assert!(js_message.starts_with("guest key package rejected:"));
        // And the group is still usable.
        let w = alice.add_member_inner(&room, &bob.key_package().unwrap(), b"bob").unwrap().welcome;
        bob.join_from_welcome_inner(&w).unwrap();
        assert_eq!(alice.groups[&room].epoch().as_u64(), epoch.as_u64() + 1);
    }

    // ---- C1 (c): staged commits ----

    #[test]
    fn c1c_a_staged_commit_that_drops_0xff02_fails_closed() {
        let room = b"room-c1c-drop".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let epoch = bob.groups[&room].epoch();
        let drop_it = vec![host_ext(&alice), rc_ext(&[0xFF01])];
        let commit = gce_commit_bytes(&mut alice, &room, drop_it);
        let error = native_stage(&mut bob, &room, &commit).expect_err("dropping 0xFF02 must fail closed");
        assert!(error.contains("0xFF02"), "{error}");
        assert!(bob.pending_commits.is_empty(), "nothing is staged");
        assert_eq!(bob.groups[&room].epoch(), epoch, "bob's epoch is unmoved");
        assert!(bob.groups[&room].extensions().unknown(0xFF02).is_some());
    }

    #[test]
    fn c1c_a_staged_commit_that_modifies_the_0xff02_body_fails_closed() {
        for body in [&[0x02u8, 0x02][..], &[0x03, 0x01], &[0x02, 0x01, 0x00], &[]] {
            let room = b"room-c1c-modify".to_vec();
            let (mut alice, mut bob) = v2_pair(&room);
            let epoch = bob.groups[&room].epoch();
            let exts: Vec<Extension> = current_exts(&alice, &room)
                .into_iter()
                .map(|e| if e.extension_type() == ExtensionType::Unknown(0xFF02) { media_ext(body) } else { e })
                .collect();
            let commit = gce_commit_bytes(&mut alice, &room, exts);
            let error = native_stage(&mut bob, &room, &commit)
                .expect_err(&format!("body {body:02x?} must fail closed"));
            assert!(error.contains("0xFF02"), "{error}");
            assert!(bob.pending_commits.is_empty());
            assert_eq!(bob.groups[&room].epoch(), epoch, "bob's epoch is unmoved");
        }
    }

    #[test]
    fn c1c_an_honest_gce_commit_that_preserves_0xff02_still_stages() {
        let room = b"room-c1c-honest".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let bob_key = bob.signer.to_public_vec();
        let exts = with_latch_host(alice.groups[&room].extensions(), &bob_key, b"bob").unwrap();
        let exts: Vec<Extension> = exts.iter().cloned().collect();
        let commit = gce_commit_bytes(&mut alice, &room, exts);
        native_stage(&mut bob, &room, &commit).expect("a host handoff preserves 0xFF02 and stages");
        assert!(bob.pending_commits.contains_key(&room));
    }

    // ---- C1 (d): a v1 group is never silently upgraded ----

    #[test]
    fn c1d_a_staged_commit_that_upgrades_a_v1_group_to_v2_is_refused() {
        let room = b"room-c1d-upgrade".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();
        create_v1_group(&mut alice, &room);
        let w = add_member_native(&mut alice, &room, &bob.key_package().unwrap());
        join_unchecked(&mut bob, &w);
        assert!(validate_media_profile(bob.groups[&room].extensions().iter()).is_err(), "bob holds a v1 group");
        let epoch = bob.groups[&room].epoch();
        let upgrade = vec![host_ext(&alice), media_ext(&[0x02, 0x01]), rc_ext(&[0xFF01, 0xFF02])];
        assert!(validate_media_profile(upgrade.iter()).is_ok(), "the proposed set is itself a valid v2 set");
        let commit = gce_commit_bytes(&mut alice, &room, upgrade);
        let error = native_stage(&mut bob, &room, &commit).expect_err("silent upgrade must be refused");
        assert!(error.contains("0xFF02"), "{error}");
        assert!(bob.pending_commits.is_empty());
        assert_eq!(bob.groups[&room].epoch(), epoch, "bob stays at the v1 epoch");
    }

    #[test]
    fn c1d_a_v1_group_gets_no_key_and_no_descriptor_and_burns_no_serial() {
        let room = b"room-c1d-nokey".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        create_v1_group(&mut alice, &room);
        assert!(alice.allocate_sender_key_inner(&room).is_err());
        assert!(alice.sender_key_inner(&room, 0).is_err());
        assert!(alice.media_epoch_descriptor_inner(&room).is_err());
        assert_eq!(alice.next_serial, 0, "a refusal does not consume a serial");
        assert!(alice.live_serials.get(&room).map_or(true, |s| s.is_empty()));
    }

    // ---- F-M1-3: a group at any other suite is refused ----

    #[test]
    fn media_exports_refuse_a_group_at_another_ciphersuite() {
        let room = b"room-foreign-suite".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        let classical = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
        let caps = Capabilities::new(
            Some(&[ProtocolVersion::Mls10]),
            Some(&[classical]),
            Some(&[ExtensionType::Unknown(0xFF01), ExtensionType::Unknown(0xFF02)]),
            None,
            Some(&[CredentialType::Basic]),
        );
        let exts = latch_host_extensions(&alice.signer.to_public_vec(), b"alice").unwrap();
        // A valid v2 profile, so only the suite can be the reason for refusal.
        assert!(validate_media_profile(exts.iter()).is_ok());
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(classical)
            .capabilities(caps)
            .with_group_context_extensions(exts)
            .build();
        let group = MlsGroup::new_with_group_id(
            &alice.provider,
            &alice.signer,
            &config,
            GroupId::from_slice(&room),
            alice.credential.clone(),
        )
        .unwrap();
        assert_ne!(group.ciphersuite(), CIPHERSUITE);
        alice.groups.insert(room.clone(), group);
        let e1 = alice.allocate_sender_key_inner(&room).expect_err("allocate");
        let e2 = alice.sender_key_inner(&room, 0).expect_err("sender_key");
        let e3 = alice.media_epoch_descriptor_inner(&room).err().expect("descriptor");
        for e in [&e1, &e2, &e3] {
            assert!(e.contains("ciphersuite"), "refused for the suite: {e}");
        }
        assert_eq!(alice.next_serial, 0, "no serial was consumed");
        assert!(alice.live_serials.get(&room).map_or(true, |s| s.is_empty()), "no key was issued");
    }

    // ---- guard: staged state and self removal (contract 51) ----

    #[test]
    fn media_exports_refuse_while_a_commit_is_staged_and_work_again_after_reject() {
        let room = b"room-staged".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let carol = LatchClient::new(b"carol").unwrap();
        let (serial, key) = bob.allocate_sender_key_inner(&room).unwrap();
        let commit = alice.add_member_inner(&room, &carol.key_package().unwrap(), b"carol").unwrap().commit;
        native_stage(&mut bob, &room, &commit).unwrap();
        assert!(bob.pending_commits.contains_key(&room));
        let next = bob.next_serial;
        let e1 = bob.allocate_sender_key_inner(&room).expect_err("allocate while staged");
        let e2 = bob.sender_key_inner(&room, serial).expect_err("sender_key while staged");
        let e3 = bob.media_epoch_descriptor_inner(&room).err().expect("descriptor while staged");
        for e in [&e1, &e2, &e3] {
            assert!(e.contains("staged"), "{e}");
        }
        assert_eq!(bob.next_serial, next, "a refused allocate consumes no serial");
        // Reject restores service at the old epoch with the same key.
        bob.reject_staged_commit(&room).unwrap();
        assert_eq!(bob.sender_key_inner(&room, serial).unwrap(), key);
    }

    #[test]
    fn media_exports_refuse_after_self_removal() {
        let room = b"room-selfremoved".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let (serial, _) = bob.allocate_sender_key_inner(&room).unwrap();
        let bob_leaf = bob.groups[&room].own_leaf_index().u32();
        let removal = alice.remove_member(&room, bob_leaf).unwrap();
        native_stage(&mut bob, &room, &removal).unwrap();
        bob.accept_staged_commit(&room).unwrap();
        assert!(!bob.groups[&room].is_active(), "bob was removed");
        let next = bob.next_serial;
        let e1 = bob.allocate_sender_key_inner(&room).expect_err("allocate after removal");
        let e2 = bob.sender_key_inner(&room, serial).expect_err("sender_key after removal");
        let e3 = bob.media_epoch_descriptor_inner(&room).err().expect("descriptor after removal");
        for e in [&e1, &e2, &e3] {
            assert!(e.contains("removed"), "refused as removed (not by an incidental exporter error): {e}");
        }
        assert_eq!(bob.next_serial, next, "no serial is consumed after removal");
    }

    // ---- Package tests 1-6, 9 (F2 section 5) ----

    /// Test 1.
    #[test]
    fn p1_allocate_twice_gives_distinct_serials_each_the_previous_plus_one() {
        let room = b"room-p1".to_vec();
        let (mut alice, _bob) = v2_pair(&room);
        assert_eq!(alice.next_serial, 0, "the counter starts at 0");
        let (s0, k0) = alice.allocate_sender_key_inner(&room).unwrap();
        let (s1, k1) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(s0, 0);
        assert_eq!(s1, s0 + 1);
        assert_ne!(k0, k1, "distinct serials give distinct keys");
        assert_eq!(k0.len(), 16);
        assert_eq!(alice.next_serial, 2);
        // The wasm-facing signatures take no serial: allocate(group_id) only. A caller
        // cannot name one; sender_key's serial is only looked up in the live set.
        let (s2, _) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(s2, 2);
    }

    /// A failure after the serial is consumed still burns it (F2 3.2): a group whose
    /// id cannot be serialized into C (empty) fails inside the derivation.
    #[test]
    fn p1_a_failure_after_the_increment_still_burns_the_serial() {
        let room: Vec<u8> = Vec::new();
        let mut alice = LatchClient::new(b"alice").unwrap();
        alice.create_group(&room).unwrap();
        let before = alice.next_serial;
        let error = alice.allocate_sender_key_inner(&room).expect_err("empty group id cannot form C");
        assert!(error.contains("group_id"), "{error}");
        assert_eq!(alice.next_serial, before + 1, "the serial was burned, not reused");
        assert!(alice.live_serials.get(&room).map_or(true, |s| s.is_empty()), "and it is not live");
    }

    /// Test 2, part 1: live behaviour of sender_key, against an independent derivation.
    #[test]
    fn p2_sender_key_answers_only_live_issued_serials_and_matches_an_independent_derivation() {
        let room = b"room-p2".to_vec();
        let (mut alice, _bob) = v2_pair(&room);
        assert!(alice.sender_key_inner(&room, 0).is_err(), "unissued serial");
        let (serial, key) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(serial, 0);
        let leaf = alice.groups[&room].own_leaf_index().u32();
        // Independent: R through the test-utils exporter path with a C built from the raw
        // GroupContext bytes, then RFC 5869 HKDF built from HMAC.
        let expected = ref_key(&alice, &room, leaf, serial, 1);
        assert_eq!(key, expected, "allocate_sender_key == HKDF(R, LMW2||serial||suite)");
        assert_eq!(alice.sender_key_inner(&room, serial).unwrap(), expected);
        assert!(alice.sender_key_inner(&room, 1).is_err(), "unissued serial 1");
        assert!(alice.sender_key_inner(&room, u32::MAX).is_err(), "unissued serial MAX");
        alice.retire_sender_serial_inner(&room, serial);
        assert!(alice.sender_key_inner(&room, serial).is_err(), "retired serial");
        alice.retire_sender_serial_inner(&room, serial); // idempotent
        alice.retire_sender_serial_inner(&room, 77); // unknown serial: no effect, no panic
        assert!(alice.sender_key_inner(&room, serial).is_err(), "still retired");
        let (next, _) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(next, 1, "a retired serial is never reissued");
        assert!(alice.sender_key_inner(&room, serial).is_err(), "retired serial never live again");
    }

    /// Test 2, part 2: K-from-R for the frozen real-group R equals what the Node and Python
    /// references derive (the frames' `key_hex`). The frozen R cannot be re-derived from the
    /// frozen GroupContext (M1 vet N-1), so the GC->R stage is covered live above and this
    /// covers R->K against the committed vectors. A missing fixture FAILS (F-M1-1).
    #[cfg(feature = "test-utils")]
    #[test]
    fn p2_worker_key_from_the_frozen_real_group_root_equals_the_reference_vectors() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../docs/evidence/p0-simulcast-spike/media-v2-real-group.json");
        let frozen = std::fs::read_to_string(&path).expect("frozen real-group fixture must exist and be readable");
        let field = |name: &str| {
            let key = format!("\"{name}\": \"");
            let start = frozen.find(&key).expect(name) + key.len();
            frozen[start..start + frozen[start..].find('"').unwrap()].to_string()
        };
        let root = unhex(&field("sender_root_hex"));
        assert_eq!(root.len(), 32);
        let crypto = OpenMlsRustCrypto::default();
        let mut checked = 0;
        let mut rest = frozen.as_str();
        while let Some(k) = rest.find("\"key_hex\": \"") {
            let before = &rest[..k];
            let ws = before.rfind("\"worker_serial\": ").expect("worker_serial precedes key_hex")
                + "\"worker_serial\": ".len();
            let serial: u32 = before[ws..].split(',').next().unwrap().trim().parse().unwrap();
            let after = &rest[k + "\"key_hex\": \"".len()..];
            let key_hex = &after[..after.find('"').unwrap()];
            let derived = worker_key(crypto.crypto(), &root, serial, 1).unwrap();
            assert_eq!(hexs(&derived), key_hex, "serial {serial}: production K-from-R == reference vector");
            checked += 1;
            rest = &after[key_hex.len()..];
        }
        assert_eq!(checked, 4, "all four frozen frames were compared");
    }

    /// Test 3.
    #[test]
    fn p3_after_a_commit_sender_key_returns_a_different_key() {
        let room = b"room-p3".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let carol = LatchClient::new(b"carol").unwrap();
        let (serial, before) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(alice.sender_key_inner(&room, serial).unwrap(), before);
        let commit = alice.add_member_inner(&room, &carol.key_package().unwrap(), b"carol").unwrap().commit;
        native_stage(&mut bob, &room, &commit).unwrap();
        let leaf = alice.groups[&room].own_leaf_index().u32();
        let after = alice.sender_key_inner(&room, serial).unwrap();
        assert_ne!(after, before, "a new epoch derives a new key for the same serial");
        assert_eq!(after, ref_key(&alice, &room, leaf, serial, 1), "and it is the new epoch's derivation");
        // A fresh allocation at the new epoch also differs from the old key.
        let (s1, k1) = alice.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(s1, 1);
        assert_ne!(k1, before);
    }

    /// Production reads the GroupContext through `public_group().group_context()` because
    /// `export_group_context()` is test-utils-only in openmls 0.9.0: they must be the same bytes.
    #[cfg(feature = "test-utils")]
    #[test]
    fn production_group_context_source_equals_export_group_context() {
        let room = b"room-gc-source".to_vec();
        let (alice, _bob) = v2_pair(&room);
        let group = &alice.groups[&room];
        assert_eq!(
            group.public_group().group_context().tls_serialize_detached().unwrap(),
            group.export_group_context().tls_serialize_detached().unwrap()
        );
    }

    /// Test 4.
    #[test]
    fn p4_descriptor_carries_no_self_root_and_other_roots_match_an_independent_derivation() {
        let room = b"room-p4".to_vec();
        let (mut alice, _bob) = v2_pair(&room);
        let carol = LatchClient::new(b"carol").unwrap();
        alice.add_member_inner(&room, &carol.key_package().unwrap(), b"carol").unwrap();
        let d = alice.media_epoch_descriptor_inner(&room).unwrap();
        let group = &alice.groups[&room];
        let gc = group.public_group().group_context().tls_serialize_detached().unwrap();
        assert_eq!(d.epoch, group.epoch().as_u64());
        assert_eq!(d.epoch, 2);
        assert_eq!(d.context_hash, alice.provider.crypto().hash(HashType::Sha2_256, &gc).unwrap());
        assert_eq!(d.self_leaf, group.own_leaf_index().u32());
        let mut roster: Vec<u32> = group.members().map(|m| m.index.u32()).collect();
        roster.sort();
        let mut got = d.roster.clone();
        got.sort();
        assert_eq!(got, roster);
        assert_eq!(roster.len(), 3);
        // No root for self, in any form.
        let self_root = ref_root(&alice, &room, d.self_leaf);
        assert!(d.roots.iter().all(|r| r.leaf != d.self_leaf), "no entry for the self leaf");
        assert!(d.roots.iter().all(|r| r.root != self_root), "the self root appears nowhere");
        // Roots for every other leaf, equal to the independent derivation.
        let mut others: Vec<u32> = roster.iter().copied().filter(|l| *l != d.self_leaf).collect();
        others.sort();
        let mut root_leaves: Vec<u32> = d.roots.iter().map(|r| r.leaf).collect();
        root_leaves.sort();
        assert_eq!(root_leaves, others);
        for r in &d.roots {
            assert_eq!(r.root.len(), 32);
            assert_eq!(r.root, ref_root(&alice, &room, r.leaf), "leaf {}", r.leaf);
        }
    }

    /// Test 5.
    #[test]
    fn p5_allocate_at_u32_max_succeeds_then_fails_closed_without_wrapping() {
        let room = b"room-p5".to_vec();
        let (mut alice, _bob) = v2_pair(&room);
        alice.next_serial = u32::MAX as u64;
        let (serial, key) = alice.allocate_sender_key_inner(&room).expect("2^32-1 is the last serial");
        assert_eq!(serial, u32::MAX);
        assert_eq!(key.len(), 16);
        assert_eq!(alice.next_serial, 1u64 << 32);
        for _ in 0..2 {
            let error = alice.allocate_sender_key_inner(&room).expect_err("exhausted: fails closed");
            assert!(error.contains("exhausted"), "{error}");
            assert_eq!(alice.next_serial, 1u64 << 32, "the counter did not wrap or move");
        }
        assert_eq!(
            alice.live_serials[&room].iter().copied().collect::<Vec<u32>>(),
            vec![u32::MAX],
            "serial 0 was never reissued"
        );
        assert!(alice.sender_key_inner(&room, 0).is_err());
        assert!(alice.sender_key_inner(&room, u32::MAX).is_ok());
    }

    /// Test 6: the counter lives in the client; a new client restarts at 0, and under a
    /// different GroupContext its keys differ from the first client's.
    #[test]
    fn p6_a_new_client_starts_at_zero_under_a_different_context() {
        let room = b"room-p6".to_vec();
        let (mut first, first_bob) = v2_pair(&room);
        let (_, k_first) = first.allocate_sender_key_inner(&room).unwrap();
        let first_hash = first.media_epoch_descriptor_inner(&room).unwrap().context_hash;
        drop(first);
        drop(first_bob);
        let (mut second, _b) = v2_pair(&room);
        assert_eq!(second.next_serial, 0, "a new client has a fresh counter");
        let (s, k_second) = second.allocate_sender_key_inner(&room).unwrap();
        assert_eq!(s, 0, "serial 0 again");
        assert_ne!(second.media_epoch_descriptor_inner(&room).unwrap().context_hash, first_hash);
        assert_ne!(k_first, k_second, "same serial, same group id, different context: different key");
    }

    /// Serials die with the group state; the counter is never rewound.
    #[test]
    fn delete_group_clears_live_serials_and_never_rewinds_the_counter() {
        let room = b"room-delete".to_vec();
        let mut alice = LatchClient::new(b"alice").unwrap();
        alice.create_group(&room).unwrap();
        let (s0, _) = alice.allocate_sender_key_inner(&room).unwrap();
        alice.delete_group(&room);
        assert!(alice.live_serials.get(&room).is_none(), "the deleted group's live serials are gone");
        assert!(alice.sender_key_inner(&room, s0).is_err(), "a serial from the deleted group is not live");
        // (OpenMLS storage refuses re-creating the same id in one provider, so continue in another group.)
        let other = b"room-delete-2".to_vec();
        alice.create_group(&other).unwrap();
        let (s1, _) = alice.allocate_sender_key_inner(&other).unwrap();
        assert_eq!(s1, s0 + 1, "the counter is never rewound");
    }

    /// Test 9 (Rust half): frame_suite 1 and a test-only value 2 derive different K, and
    /// the suite byte is the last byte of worker_info.
    #[test]
    fn p9_frame_suite_is_bound_into_worker_info() {
        let crypto = OpenMlsRustCrypto::default();
        let root = [0x5au8; 32];
        let k1 = worker_key(crypto.crypto(), &root, 7, 1).unwrap();
        let k2 = worker_key(crypto.crypto(), &root, 7, 2).unwrap();
        assert_ne!(k1, k2, "frame suite 1 and 2 derive different keys");
        assert_eq!(k1, ref_hkdf(crypto.crypto(), &root, &[0u8; 32], &ref_worker_info(7, 1), 16));
        assert_eq!(k2, ref_hkdf(crypto.crypto(), &root, &[0u8; 32], &ref_worker_info(7, 2), 16));
        assert_ne!(
            k1,
            ref_hkdf(crypto.crypto(), &root, &[0u8; 32], b"LMW2\x00\x00\x00\x07", 16),
            "the 8-byte info without the suite byte derives something else"
        );
        assert_ne!(worker_key(crypto.crypto(), &root, 8, 1).unwrap(), k1, "the serial separates keys too");
        assert_eq!(k1.len(), 16);
    }

    /// The exporter context C: layout and bounds.
    #[test]
    fn sender_exporter_context_layout_and_bounds() {
        let hash = [0xabu8; 32];
        let c = sender_exporter_context(0x004f, 5, 3, b"gid", &hash).unwrap();
        assert_eq!(c.len(), 52 + 3);
        assert_eq!(&c[..4], b"LMC2");
        assert_eq!(&c[4..6], &[0x00, 0x4f]);
        assert_eq!(&c[6..14], &5u64.to_be_bytes());
        assert_eq!(&c[14..18], &3u32.to_be_bytes());
        assert_eq!(&c[18..20], &[0x00, 0x03]);
        assert_eq!(&c[20..23], b"gid");
        assert_eq!(&c[23..], &hash);
        assert!(sender_exporter_context(0x004f, 5, 3, b"", &hash).is_err(), "empty group id");
        assert!(sender_exporter_context(0x004f, 5, 3, &vec![0u8; 65536], &hash).is_err(), "over 65535");
        assert!(sender_exporter_context(0x004f, 5, 3, &vec![0u8; 65535], &hash).is_ok(), "exactly 65535");
    }

    // ---- P-0a M3 folded conditions (board 15:44): test-only, no production change ----

    /// F-M2-1 (join refusal ORDER). The profile check must run on the staged
    /// Welcome, before `into_group`. If it ran after, a refused v1 Welcome would
    /// already have written group state into provider storage. Pins that
    /// consequence. Finding at this SHA: OpenMLS's `new_from_welcome` already
    /// consumes the key package's private half, so the exported package cannot
    /// be reused after a refusal in production either; a fresh package is what
    /// must still join a v2 room.
    #[test]
    fn f_m2_1_a_refused_v1_welcome_leaves_no_group_state_and_the_client_still_joins_v2() {
        let v1_room = b"room-f-m2-1-v1".to_vec();
        let v2_room = b"room-f-m2-1-v2".to_vec();
        let mut v1_host = LatchClient::new(b"v1-host").unwrap();
        let mut v2_host = LatchClient::new(b"v2-host").unwrap();
        let mut bob = LatchClient::new(b"bob").unwrap();

        create_v1_group(&mut v1_host, &v1_room);
        let v1_welcome = add_member_native(&mut v1_host, &v1_room, &bob.key_package().unwrap());
        let error = bob.join_from_welcome_inner(&v1_welcome).expect_err("a v1 Welcome must be refused");
        assert!(error.contains("0xFF02"), "{error}");
        assert!(bob.groups.is_empty(), "no in-memory group after the refusal");
        let stored = MlsGroup::load(bob.provider.storage(), &GroupId::from_slice(&v1_room)).unwrap();
        assert!(stored.is_none(), "provider storage holds no group after the refusal");

        v2_host.create_group(&v2_room).unwrap();
        let v2_welcome = v2_host.add_member_inner(&v2_room, &bob.key_package().unwrap(), b"bob").unwrap().welcome;
        let joined = bob.join_from_welcome_inner(&v2_welcome).expect("the client still joins a v2 room");
        assert_eq!(joined, v2_room);
        assert!(bob.allocate_sender_key_inner(&v2_room).is_ok(), "and the v2 group is usable for media");
    }

    /// F-M2-2 (descriptor roster source under a leaf-index gap). Removing a MIDDLE
    /// member leaves leaves {0, 2}. The roster and the roots must come from the
    /// group's members, not from a dense 0..count range.
    #[test]
    fn f_m2_2_descriptor_roster_and_roots_follow_the_gapped_leaf_indices() {
        let room = b"room-f-m2-2".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let mut carol = LatchClient::new(b"carol").unwrap();
        let add = alice.add_member_inner(&room, &carol.key_package().unwrap(), b"carol").unwrap();
        native_stage(&mut bob, &room, &add.commit).unwrap();
        bob.accept_staged_commit(&room).unwrap();
        carol.join_from_welcome_inner(&add.welcome).unwrap();
        let bob_leaf = bob.groups[&room].own_leaf_index().u32();
        assert_eq!(bob_leaf, 1, "bob is the middle leaf");
        alice.remove_member(&room, bob_leaf).unwrap();

        let d = alice.media_epoch_descriptor_inner(&room).unwrap();
        let mut roster = d.roster.clone();
        roster.sort();
        assert_eq!(roster, vec![0, 2], "the roster has the gap");
        assert_eq!(d.self_leaf, 0);
        let root_leaves: Vec<u32> = d.roots.iter().map(|r| r.leaf).collect();
        assert_eq!(root_leaves, vec![2], "roots are for the gapped leaf 2 only, none for the removed leaf 1");
        for r in &d.roots {
            assert_eq!(r.root, ref_root(&alice, &room, r.leaf), "leaf {}", r.leaf);
        }
        // The carol client holds the same gapped view of the same epoch.
        let carol_room_leaf = carol.groups[&room].own_leaf_index().u32();
        assert_eq!(carol_room_leaf, 2);
    }

    /// N-M2-1 (sec rev m24-extra-test.rs, sha256 9b02c9ba..d749): an OWN commit
    /// staged but not merged must refuse media exports too; this is the
    /// `group.pending_commit()` half of the guard in `media_group`, which the
    /// received-commit map alone does not cover.
    #[test]
    fn own_commit_staged_not_merged_refuses_media() {
        let room = b"room-own-staged".to_vec();
        let (mut alice, _bob) = v2_pair(&room);
        let (serial, _) = alice.allocate_sender_key_inner(&room).unwrap();
        {
            let group = alice.groups.get_mut(&room).unwrap();
            let _bundle = group
                .commit_builder()
                .consume_proposal_store(false)
                .load_psks(alice.provider.storage())
                .unwrap()
                .build(alice.provider.rand(), alice.provider.crypto(), &alice.signer, |_| true)
                .unwrap()
                .stage_commit(&alice.provider)
                .unwrap();
        }
        assert!(alice.groups[&room].pending_commit().is_some(), "own commit is staged, not merged");
        assert!(alice.pending_commits.is_empty(), "nothing in the received map");
        assert!(alice.sender_key_inner(&room, serial).is_err(), "sender_key must refuse while an own commit is staged");
        assert!(alice.allocate_sender_key_inner(&room).is_err(), "allocate must refuse");
        assert!(alice.media_epoch_descriptor_inner(&room).is_err(), "descriptor must refuse");
    }

    // ---- TEST-COMMIT-REFUSALS-1: the receiver's counts for commits the policy refuses ----

    /// `process_message`'s StagedCommit arm, natively: the same OpenMLS
    /// `process_message`, the same `resolve_sender` against the pre-merge tree,
    /// the same `resolve_proposals` and the same `stage_remote_commit` (which
    /// runs `check_staged_media_profile`). Only the closing `to_js` is left out,
    /// because a `JsValue` cannot be built off wasm. Returns the `sender` and
    /// `proposals` that `process_message` hands to `commitVerdict` (app.js), and
    /// leaves the commit staged, as `process_message` does.
    fn receive_commit(
        client: &mut LatchClient,
        gid: &[u8],
        message: &[u8],
    ) -> Result<(SenderInfo, ProposalsInfo), String> {
        let group = client.groups.get_mut(gid).ok_or("unknown group")?;
        let msg = MlsMessageIn::tls_deserialize_exact(message).map_err(|e| format!("{e:?}"))?;
        let protocol_message = msg
            .try_into_protocol_message()
            .map_err(|e| format!("{e:?}"))?;
        let processed = group
            .process_message(&client.provider, protocol_message)
            .map_err(|e| format!("{e:?}"))?;
        let sender = resolve_sender(group, processed.sender());
        match processed.into_content() {
            ProcessedMessageContent::StagedCommitMessage(staged_commit) => {
                let proposals = resolve_proposals(group, &staged_commit)
                    .map_err(|_| "resolve_proposals refused the commit".to_string())?;
                client.stage_remote_commit(gid, *staged_commit)?;
                Ok((sender, proposals))
            }
            _ => Err("not a commit from another member".to_string()),
        }
    }

    /// P1A-3, WASM half (F2-2): a GroupContextExtensions proposal is counted
    /// whatever it carries. Bob is a member but not the host; his GCE keeps the
    /// media profile and RequiredCapabilities and drops `latch_host`. It stages
    /// at alice and decodes to no host, so the count is the only thing
    /// `commitVerdict` can refuse it on: counted as 0, it would be accepted and
    /// leave the room with no host.
    #[test]
    fn a_non_host_gce_that_strips_latch_host_stages_and_is_still_counted() {
        let room = b"room-strip-host".to_vec();
        let (mut alice, mut bob) = v2_pair(&room);
        let before = current_exts(&bob, &room);
        assert!(
            before.contains(&host_ext(&alice)),
            "the room starts with alice as latch_host"
        );
        let stripped: Vec<Extension> = before
            .iter()
            .filter(|e| e.extension_type() != ExtensionType::Unknown(LATCH_HOST_EXTENSION_TYPE))
            .cloned()
            .collect();
        assert_eq!(
            stripped.len(),
            before.len() - 1,
            "only latch_host is dropped"
        );
        let commit = gce_commit_bytes(&mut bob, &room, stripped);

        let (sender, proposals) = receive_commit(&mut alice, &room, &commit)
            .expect("a member's GCE that strips latch_host stages at a Latch receiver");
        assert_eq!(sender.kind, "member");
        assert_eq!(
            sender.signature_key,
            Some(bob.signer.to_public_vec()),
            "the committer is bob, not the host"
        );
        assert!(
            proposals.group_context_extensions.is_none(),
            "a GCE without latch_host decodes to no host"
        );
        assert_eq!(
            proposals.group_context_extensions_count, 1,
            "a GCE that strips latch_host is still counted"
        );
        assert!(proposals.add.is_empty() && proposals.update.is_empty());
        assert!(proposals.remove.is_empty() && proposals.self_remove.is_empty());
        assert_eq!((proposals.psk, proposals.other), (0, 0));
    }

    /// C2-N1 / F2-1 (P8): an outsider holding a GroupInfo with the ratchet tree
    /// joins by external commit. At a Latch receiver it stages with sender
    /// `newMemberCommit` and no Add, Update, Remove, GCE or PSK: its ExternalInit
    /// is reported only in `other`, and `other > 0` is the one rule in
    /// `commitVerdict` that refuses it. Not counted, the outsider would be let in
    /// without the host's Add and would hold the next epoch's media keys.
    #[test]
    fn an_external_commit_stages_with_its_external_init_counted_in_other() {
        let room = b"room-external-commit".to_vec();
        let (mut alice, bob) = v2_pair(&room);
        let group_info = bob.groups[&room]
            .export_group_info(bob.provider.crypto(), &bob.signer, true)
            .unwrap()
            .to_bytes()
            .unwrap();
        let verifiable = match MlsMessageIn::tls_deserialize_exact(&group_info)
            .unwrap()
            .extract()
        {
            MlsMessageBodyIn::GroupInfo(group_info) => group_info,
            _ => panic!("not a GroupInfo"),
        };
        let eve = LatchClient::new(b"eve").unwrap();
        let (_eve_group, bundle) = MlsGroup::external_commit_builder()
            .with_config(
                MlsGroupJoinConfig::builder()
                    .use_ratchet_tree_extension(true)
                    .build(),
            )
            .build_group(&eve.provider, verifiable, eve.credential.clone())
            .unwrap()
            .leaf_node_parameters(
                LeafNodeParameters::builder()
                    .with_capabilities(latch_capabilities())
                    .build(),
            )
            .load_psks(eve.provider.storage())
            .unwrap()
            .build(
                eve.provider.rand(),
                eve.provider.crypto(),
                &eve.signer,
                |_| true,
            )
            .unwrap()
            .finalize(&eve.provider)
            .unwrap();
        let (commit, _, _) = bundle.into_contents();
        let commit = commit.to_bytes().unwrap();
        let epoch = alice.groups[&room].epoch().as_u64();

        let (sender, proposals) = receive_commit(&mut alice, &room, &commit)
            .expect("an outsider's external commit stages at a Latch receiver");
        assert_eq!(sender.kind, "newMemberCommit");
        assert_eq!(
            sender.signature_key, None,
            "no leaf, so no key that could match the host"
        );
        assert!(
            proposals.add.is_empty(),
            "the outsider is not an Add, so the Add rule cannot see it"
        );
        assert!(proposals.update.is_empty() && proposals.remove.is_empty());
        assert!(proposals.self_remove.is_empty());
        assert_eq!(proposals.group_context_extensions_count, 0);
        assert_eq!(proposals.psk, 0);
        assert_eq!(proposals.other, 1, "the ExternalInit is counted in other");
        assert_eq!(
            alice.groups[&room].epoch().as_u64(),
            epoch,
            "staged, not merged"
        );
    }
}
