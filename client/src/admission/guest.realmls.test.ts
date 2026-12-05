// @vitest-environment node
/**
 * The guest flow against real OpenMLS (`client/pkg-node`), spec 1.6.
 *
 * The directive named `scripts/mls.test.cjs` for real-MLS work, but that file
 * is CommonJS and the guest flow is one TypeScript module, so these run under
 * vitest, which can drive both. The pure-MLS facts stay in `test:mls`.
 */
import { expect, it, vi } from 'vitest';
import { LatchClient } from '../../pkg-node/latch_mls.js';
import { admitAuth, deriveAdmissionKeys, newKnockId, sha256 } from './index';
import type { Bytes } from './encoding';
import { createGuestReceive } from './guest';
import { generateRoomSecret } from './secret';

const bytes = (text: string): Bytes => new TextEncoder().encode(text);
const copy = (value: Uint8Array): Bytes => new Uint8Array(value);

function guestSide(roomId: string, client: LatchClient) {
  const keysPromise = deriveAdmissionKeys(generateRoomSecret(), roomId);
  const kpHashPromise = sha256(copy(client.key_package()));
  const knockId = newKnockId();
  const joinFromWelcome = vi.fn((welcome: Bytes) => {
    const groupId = copy(client.join_from_welcome(welcome));
    const extensions = client.group_extensions(groupId);
    return {
      groupId,
      latchHost: copy(extensions.latchHost.signatureKey),
      memberSignatureKeys: client.members(groupId).map((member: { signatureKey: Uint8Array }) => copy(member.signatureKey)),
    };
  });
  const discardAndReturnToGate = vi.fn();
  const onAdmitted = vi.fn();
  return { keysPromise, kpHashPromise, knockId, joinFromWelcome, discardAndReturnToGate, onAdmitted };
}

it('real MLS: a valid pair joins the room and only then starts the call view', async () => {
  const host = new LatchClient(bytes('host'));
  const guest = new LatchClient(bytes('guest1'));
  const room = bytes('room-real');
  try {
    host.create_group(room);
    const added = host.add_member(room, guest.key_package(), bytes('guest1'));
    const side = guestSide('room-real', guest);
    const [keys, kpHash] = await Promise.all([side.keysPromise, side.kpHashPromise]);
    const welcome = copy(added.welcome);
    const auth = await admitAuth(keys, {
      roomId: 'room-real',
      clientId: 'guest1',
      kpHash,
      knockId: side.knockId,
      welcomeHash: await sha256(welcome),
    });
    const receive = createGuestReceive({
      keys, roomId: 'room-real', clientId: 'guest1', kpHash, knockId: side.knockId,
      joinFromWelcome: side.joinFromWelcome,
      discardAndReturnToGate: side.discardAndReturnToGate,
      onAdmitted: side.onAdmitted,
    });

    expect(await receive.receive({ data: welcome, admit: { knockId: side.knockId, admitAuth: auth } })).toBe('admitted');
    expect(side.joinFromWelcome).toHaveBeenCalledTimes(1);
    expect(side.onAdmitted).toHaveBeenCalledTimes(1);
    expect(side.discardAndReturnToGate).not.toHaveBeenCalled();
    expect(guest.has_group(room)).toBe(true);
    expect(host.export_media_key(room)).toEqual(guest.export_media_key(room));
  } finally {
    host.free(); guest.free();
  }
});

it('real MLS: a genuine admitAuth paired with another group Welcome is refused before any MLS call', async () => {
  const host = new LatchClient(bytes('host'));
  const plant = new LatchClient(bytes('plant-host'));
  const guest = new LatchClient(bytes('guest1'));
  const room = bytes('room-real');
  const plantRoom = bytes('room-plant');
  try {
    host.create_group(room);
    const honest = host.add_member(room, guest.key_package(), bytes('guest1'));
    plant.create_group(plantRoom);
    const planted = plant.add_member(plantRoom, guest.key_package(), bytes('guest1'));
    const side = guestSide('room-real', guest);
    const [keys, kpHash] = await Promise.all([side.keysPromise, side.kpHashPromise]);
    const auth = await admitAuth(keys, {
      roomId: 'room-real',
      clientId: 'guest1',
      kpHash,
      knockId: side.knockId,
      welcomeHash: await sha256(copy(honest.welcome)),
    });
    const receive = createGuestReceive({
      keys, roomId: 'room-real', clientId: 'guest1', kpHash, knockId: side.knockId,
      joinFromWelcome: side.joinFromWelcome,
      discardAndReturnToGate: side.discardAndReturnToGate,
      onAdmitted: side.onAdmitted,
    });

    expect(await receive.receive({ data: copy(planted.welcome), admit: { knockId: side.knockId, admitAuth: auth } })).toBe('waiting');
    expect(side.joinFromWelcome).not.toHaveBeenCalled();
    expect(guest.has_group(room)).toBe(false);
    expect(guest.has_group(plantRoom)).toBe(false);
  } finally {
    host.free(); plant.free(); guest.free();
  }
});

it('real MLS: a plant group whose id is not roomId ends in no-host and is discarded', async () => {
  const plant = new LatchClient(bytes('plant-host'));
  const guest = new LatchClient(bytes('guest1'));
  const room = bytes('room-real');
  const plantRoom = bytes('room-plant');
  try {
    plant.create_group(plantRoom);
    const planted = plant.add_member(plantRoom, guest.key_package(), bytes('guest1'));
    const side = guestSide('room-real', guest);
    const [keys, kpHash] = await Promise.all([side.keysPromise, side.kpHashPromise]);
    const welcome = copy(planted.welcome);
    const auth = await admitAuth(keys, {
      roomId: 'room-real',
      clientId: 'guest1',
      kpHash,
      knockId: side.knockId,
      welcomeHash: await sha256(welcome),
    });
    const discard = vi.fn((check: string) => {
      side.discardAndReturnToGate(check);
      guest.delete_group(plantRoom);
    });
    const receive = createGuestReceive({
      keys, roomId: 'room-real', clientId: 'guest1', kpHash, knockId: side.knockId,
      joinFromWelcome: side.joinFromWelcome,
      discardAndReturnToGate: discard,
      onAdmitted: side.onAdmitted,
    });

    expect(await receive.receive({ data: welcome, admit: { knockId: side.knockId, admitAuth: auth } })).toBe('no-host');
    expect(side.joinFromWelcome).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith('group-id');
    expect(side.onAdmitted).not.toHaveBeenCalled();
    expect(guest.has_group(plantRoom)).toBe(false);
  } finally {
    plant.free(); guest.free();
  }
});

it('real MLS: a latch_host naming no member ends in no-host after joining', async () => {
  const host = new LatchClient(bytes('host'));
  const foreign = new LatchClient(bytes('nobody'));
  const guest = new LatchClient(bytes('guest1'));
  const room = bytes('room-real');
  try {
    foreign.create_group(bytes('foreign-room'));
    const foreignSig = copy(foreign.members(bytes('foreign-room'))[0].signatureKey);
    host.create_group(room);
    // Crown a signature key that is in no member's leaf; the guest's post-join
    // check is what must refuse it (1.6, 3.7).
    host.set_host(room, foreignSig, bytes('nobody'));
    const added = host.add_member(room, guest.key_package(), bytes('guest1'));
    const side = guestSide('room-real', guest);
    const [keys, kpHash] = await Promise.all([side.keysPromise, side.kpHashPromise]);
    const welcome = copy(added.welcome);
    const auth = await admitAuth(keys, {
      roomId: 'room-real',
      clientId: 'guest1',
      kpHash,
      knockId: side.knockId,
      welcomeHash: await sha256(welcome),
    });
    const discard = vi.fn((check: string) => {
      side.discardAndReturnToGate(check);
      guest.delete_group(room);
    });
    const receive = createGuestReceive({
      keys, roomId: 'room-real', clientId: 'guest1', kpHash, knockId: side.knockId,
      joinFromWelcome: side.joinFromWelcome,
      discardAndReturnToGate: discard,
      onAdmitted: side.onAdmitted,
    });

    expect(await receive.receive({ data: welcome, admit: { knockId: side.knockId, admitAuth: auth } })).toBe('no-host');
    expect(side.joinFromWelcome).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith('latch-host');
    expect(side.onAdmitted).not.toHaveBeenCalled();
    expect(guest.has_group(room)).toBe(false);
  } finally {
    host.free(); foreign.free(); guest.free();
  }
});
