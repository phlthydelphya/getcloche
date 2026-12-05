# Cloche | Security & privacy white paper

> A room on the internet where the conversations you have are between you and your people.

**Public beta · November 2026**

You can pull up a chair without opening an account. The host decides who comes in. Your browser seals what you say or show before it sends anything across the room. When everyone steps out, there is no recording to replay, transcript to search or attendance list to look up.

That promise rests on two choices. The browsers in the room hold the keys. The service that connects them keeps its seating list in memory and has no room database. Even an operator looking at the running relay would see traffic passing between seats without being able to read the conversation.

## The life of a room

### 1. Opening the room

When you choose **Pull up a chair**, your browser makes a fresh, random room secret. The part of an invitation before the `#` tells the service which door you want. The part after it carries the secret. Browsers leave that part out of web requests. As soon as the room page reads it, the page removes it from the address bar and replaces the current history entry. Copy the invitation using **Bring someone in**. Copying the address bar afterwards leaves out the secret.

The host also receives a private pass. A guest invitation is for sharing. Keep the host link for yourself. The room service can check its own passes without learning the room secret.

### 2. Knocking and coming in

Your guest chooses a name and knocks. Their browser sends the name in a sealed note and proves that it holds the room secret. Your browser checks that proof. You decide whether the person at the door belongs there. The name is the one your guest chose, so check through a familiar channel if you are unsure who is knocking.

Someone waiting at the door receives no call audio, video or room chat. Once you let them in, the browsers agree on fresh keys. The service carries the introductions between browsers without receiving the keys they make.

### 3. Inside the room

Your microphone, camera and screen share are **end-to-end encrypted**. Each browser seals its sound and pictures a frame at a time. A media bridge forwards them to the right seats. It needs delivery details to do that job. A browser needs the key for each frame to turn it back into words or pictures. If the sending browser lacks a usable encryption key, it drops the frame.

Room chat is for everyone inside. A private message uses a separate set of keys shared by just two browsers. Even the host has no special right to read a private exchange between two guests. The room service can see where a message goes and when it travels.

### 4. Stepping out

**Step out** stops your call, releases the camera and microphone used by the room, closes your connections and discards the active conversation keys and chat in your tab. The people staying behind change keys when your departure is confirmed. Someone arriving later cannot read the earlier chat. A dropped host connection gets a short chance to reconnect before it counts as a departure.

When the host chooses **End meeting for all**, the service immediately drops the active room record and refuses further room traffic. It closes the connections and tells the bridge to release the call. There is no later copy of the conversation to recover. A private host link loses its authority when the room ends. If that tab copied the link, it tries to clear the clipboard. Copies you pasted elsewhere, clipboard history and material someone saved are in their owners’ hands.

## What stays on your side

| In your browser | What happens there |
| --- | --- |
| Keys | The browsers use a public standard called Messaging Layer Security, or MLS, to agree on keys and change them as people come and go. A second layer seals each sound or picture frame even on its journey through the bridge. The auditor packet explains how this compares with the SFrame standard. |
| Camera effects | Background blur, low-light adjustment, grain reduction and framing run on your device. The effects files come from the room’s own site. The effects software blocks outside service requests. |
| A blurred background | Once blur is running on the outgoing picture, a missing outline of the person makes the whole picture blur. A picture the effect cannot draw is dropped. While blur is starting, or if it fails to switch on, an already-live camera can still send its ordinary view. Check your preview before showing a private space. |
| Browser preferences | Your browser can remember your theme, volume and selected camera, microphone and speaker. The room app saves no room secret, display name, conversation or list of visits in browser storage. Your browser can keep the public page address and cache the app itself. |
| A beta access pass | On a site that requires a beta pass, a first-party cookie remembers access. The separate pass service keeps a tester identifier and pass status so it can revoke access. Its records contain no room membership, call history or internet addresses. Invited guests need no room account. |

## What someone outside can see

The reference room service and bridge keep no conversation or IP address logs. The web entrance discards its logs, too. A shared, temporary limit on opening rooms helps prevent overload without building a list of callers’ addresses. The room loads its own fonts, software and effects. There are no analytics beacons, advertising trackers, crash reporters or outside content networks in the room.

Your internet provider and the hosting network can still see that a connection exists. Equipment needs your internet address while carrying a call. Packet sizes, timing and the number of connections can reveal patterns. Avoiding accounts and call records removes a way to link visits across rooms. It does not make a connection anonymous to the network.

## Who you are trusting

**The people you let in.** A person who can see or hear you can take a photograph, make a recording or copy a message. Changing keys protects the next conversation. It cannot take back something a guest already received.

**Your browser and device.** Names and chat appear as ordinary text, and the room page restricts where it can make network connections. These protections narrow the ways a malicious message can affect the page. A compromised device, a hostile extension or an altered copy of the site can still read what your browser shows or captures.

**The service delivering the page.** Someone who gains access to the relay or bridge alone cannot use the traffic there to listen to an honest browser’s encrypted call. Someone who can replace the application your browser downloads has a different kind of access. And closing a room discards its working state without promising forensic erasure of every byte in a browser or operating system.

For the protocol details, five independent checks and the evidence each check can establish, see the [auditor specification packet](CLOCHE-AUDITOR-SPEC-PACKET.md).
