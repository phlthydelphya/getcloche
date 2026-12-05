"""Independent synthetic media-v2 vector oracle; no live MLS or production keys.

Requires Python cryptography. Default verifies the frozen synthetic JSON and the
real-group JSON emitted by the mls-wasm test (media-v2-real-group.json). --write
explicitly regenerates the synthetic file after a reviewed contract change;
--write-real adds the derived frames to the Rust-emitted real-group file. Neither
mode touches client code.
"""
import hashlib
import json
from pathlib import Path
import struct
import sys

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF, HKDFExpand

FIXTURE = Path(__file__).with_name("media-v2-vectors.json")
REAL_FIXTURE = Path(__file__).with_name("media-v2-real-group.json")
# Latch's pinned MLS suite: MLS_128_MLKEM768X25519_AES128GCM_SHA256_Ed25519 (mls-wasm/src/lib.rs:17).
MLS_SUITE = 0x004F
FRAME_SUITE = 1  # AES-GCM-128; header offset 1 and bound into worker_info.
TEST_ONLY_FRAME_SUITE = 2  # never accepted on the wire; used only to prove key separation.
EXPECTED_FRAMES = 4
FRAME_SPECS = [
    ("vp8-key", 2, 10, 3, 0), ("vp8-delta", 2, 3, 3, 1),
    ("opus", 1, 1, 3, 2), ("uint32-boundary", 2, 3, 0xffffffff, 0xffffffff),
]
FOOTER = b"\x00\x18LCH2"


def vector(value):
    # All MLS opaque vectors used in these fixtures are shorter than 64 bytes.
    assert len(value) < 64
    return bytes([len(value)]) + value


def expand_label(secret, label, context, length):
    info = struct.pack(">H", length) + vector(b"MLS 1.0 " + label) + vector(context)
    return HKDFExpand(hashes.SHA256(), length, info).derive(secret)


def exporter(secret, context):
    derived = expand_label(secret, b"latch-media-sender-v2", b"", 32)
    return expand_label(derived, b"exported", hashlib.sha256(context).digest(), 32)


def exporter_context(suite, epoch, leaf, group_id, context_hash):
    assert len(context_hash) == 32 and 0 < len(group_id) <= 65535
    return (b"LMC2" + struct.pack(">HQIH", suite, epoch, leaf, len(group_id))
            + group_id + context_hash)


def worker_info(serial, frame_suite):
    return b"LMW2" + struct.pack(">I", serial) + struct.pack(">B", frame_suite)


def worker_key(root, serial, frame_suite):
    return HKDF(hashes.SHA256(), 16, b"\0" * 32, worker_info(serial, frame_suite)).derive(root)


def derive_frame(root, epoch, leaf, name, codec, prefix, serial, counter):
    plain = bytes(range(64))  # Synthetic encoded bytes, not a decodable codec frame.
    key = worker_key(root, serial, FRAME_SUITE)
    header = struct.pack(">BBBBQIII", 2, FRAME_SUITE, codec, prefix, epoch, leaf, serial, counter)
    nonce = header[12:24]
    aad = b"latch-media-frame-v2\0" + bytes([prefix]) + plain[:prefix] + header + FOOTER
    sealed = AESGCM(key).encrypt(nonce, plain[prefix:], aad)
    assert AESGCM(key).decrypt(nonce, sealed, aad) == plain[prefix:]
    return {
        "name": name, "codec": codec, "prefix_length": prefix,
        "worker_serial": serial, "frame_counter": counter,
        "plain_hex": plain.hex(), "key_hex": key.hex(), "header_hex": header.hex(),
        "nonce_hex": nonce.hex(), "aad_hex": aad.hex(),
        "wire_hex": (plain[:prefix] + sealed + header + FOOTER).hex(),
    }


def derive_frames(root, epoch, leaf):
    return [derive_frame(root, epoch, leaf, *spec) for spec in FRAME_SPECS]


def mls_varint(buf, pos):
    # RFC 9420 section 2.1.2 variable-length integer; only the 1- and 2-byte forms are used here.
    prefix = buf[pos] >> 6
    if prefix == 0:
        return buf[pos], pos + 1
    assert prefix == 1, "unsupported varint size"
    return ((buf[pos] & 0x3F) << 8) | buf[pos + 1], pos + 2


def parse_group_context(gc):
    """version u16, cipher_suite u16, group_id<V>, epoch u64 (prefix only)."""
    version, suite = struct.unpack(">HH", gc[:4])
    n, pos = mls_varint(gc, 4)
    group_id = gc[pos:pos + n]
    epoch = struct.unpack(">Q", gc[pos + n:pos + n + 8])[0]
    return version, suite, group_id, epoch


def verify_real_group(fixture):
    """Re-derive C, K, H, AAD and wire from the real group's GroupContext bytes and R only."""
    gc = bytes.fromhex(fixture["group_context_tls_hex"])
    version, suite, group_id, epoch = parse_group_context(gc)
    assert version == 1 and suite == MLS_SUITE, "real group is not at the pinned suite"
    assert suite == int(fixture["mls_suite_hex"], 16)
    assert group_id.hex() == fixture["group_id_hex"] and str(epoch) == fixture["epoch_decimal"]
    context_hash = hashlib.sha256(gc).digest()
    assert context_hash.hex() == fixture["context_hash_hex"]
    context = exporter_context(suite, epoch, fixture["leaf"], group_id, context_hash)
    assert context.hex() == fixture["exporter_context_hex"], "exporter context C mismatch"
    root = bytes.fromhex(fixture["sender_root_hex"])
    assert len(root) == 32
    return derive_frames(root, epoch, fixture["leaf"])


def build_vectors():
    # Primitive check from RFC 5869 A.1, independent of the application format.
    rfc_key = HKDF(hashes.SHA256(), 42, bytes(range(13)), bytes(range(240, 250)))
    assert rfc_key.derive(b"\x0b" * 22).hex() == (
        "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"
        "34007208d5b887185865")
    group_id = b"p0-v2"
    epoch = 0x0102030405060708  # Deliberately larger than 2^53.
    leaf = 0x01020304
    exporter_secret = bytes(range(32))
    # Syntactic GroupContext fixture, not an admissible real group/handshake.
    # It intentionally cannot establish membership or RequiredCapabilities.
    extensions = b"\xff\x02" + vector(b"\x02\x01")
    gc = (struct.pack(">HH", 1, 1) + vector(group_id) + struct.pack(">Q", epoch)
          + vector(bytes(range(32, 64))) + vector(bytes(range(64, 96)))
          + vector(extensions))
    context = exporter_context(MLS_SUITE, epoch, leaf, group_id, hashlib.sha256(gc).digest())
    root = exporter(exporter_secret, context)
    frames = derive_frames(root, epoch, leaf)
    # F2 test 9: a different frame suite must derive a different key from the same root and serial.
    suite2_key = worker_key(root, 3, TEST_ONLY_FRAME_SUITE)
    assert suite2_key != worker_key(root, 3, FRAME_SUITE)
    return {
        "notice": "Synthetic public test material only; not a valid MLS admission or production key.",
        "mls_suite_hex": "%04x" % MLS_SUITE, "frame_suite": FRAME_SUITE,
        "group_id_hex": group_id.hex(), "epoch_decimal": str(epoch), "leaf": leaf,
        "group_context_tls_hex": gc.hex(), "context_hash_hex": hashlib.sha256(gc).hexdigest(),
        "exporter_secret_hex": exporter_secret.hex(), "exporter_context_hex": context.hex(),
        "sender_root_hex": root.hex(), "suite2_worker_key_hex": suite2_key.hex(),
        "frames": frames,
    }


def verify_synthetic():
    fixture = json.loads(FIXTURE.read_bytes())
    expected = build_vectors()
    assert fixture == expected, "frozen media-v2 vector mismatch"
    # Independent per-frame loop over the FIXTURE's own frames, with a count check so a
    # skipped or truncated vector cannot pass silently.
    root = bytes.fromhex(fixture["sender_root_hex"])
    epoch = int(fixture["epoch_decimal"])
    verified = 0
    for frame, spec in zip(fixture["frames"], FRAME_SPECS, strict=True):
        assert frame == derive_frame(root, epoch, fixture["leaf"], *spec), frame["name"]
        verified += 1
    assert verified == EXPECTED_FRAMES == len(fixture["frames"]), "vector count mismatch"
    return verified


def verify_real():
    fixture = json.loads(REAL_FIXTURE.read_bytes())
    expected = verify_real_group(fixture)
    verified = 0
    for frame, want in zip(fixture["frames"], expected, strict=True):
        assert frame == want, frame["name"]
        verified += 1
    assert verified == EXPECTED_FRAMES == len(fixture["frames"]), "real-group vector count mismatch"
    return verified


if __name__ == "__main__":
    if sys.argv[1:] == ["--write"]:
        FIXTURE.write_bytes((json.dumps(build_vectors(), indent=2) + "\n").encode("utf-8"))
        print("Wrote four synthetic media-v2 vectors with LF.")
    elif sys.argv[1:] == ["--write-real"]:
        fixture = json.loads(REAL_FIXTURE.read_bytes())
        fixture.pop("frames", None)
        fixture["frames"] = verify_real_group(fixture)
        REAL_FIXTURE.write_bytes((json.dumps(fixture, indent=2) + "\n").encode("utf-8"))
        print("Wrote four real-group media-v2 frames with LF.")
    elif not sys.argv[1:]:
        synthetic = verify_synthetic()
        real = verify_real()
        print("Verified %d synthetic + %d real-group vectors (MLS suite 0x%04X, frame suite %d): "
              "exporter, HKDF, AES-GCM, framing; RFC 5869 A.1 passes."
              % (synthetic, real, MLS_SUITE, FRAME_SUITE))
    else:
        raise SystemExit("usage: verify-media-v2.py [--write | --write-real]")
