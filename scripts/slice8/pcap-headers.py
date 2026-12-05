"""Slice 8 Finding 7, test only: RTP headers and VP8 picture ids from the bridge's own captures.

Kit: docs/superpowers/plans/2026-11-29-slice8-load-qualification-kit.md

Runs inside the bridge container, standard library only, so a raw capture never leaves it:
    docker exec -i latch-pool-jvb-1 python3 -I - /tmp 100 < scripts/slice8/pcap-headers.py
argv: the capture directory (jmt.debug.pcap.directory) and the VP8 payload type(s), comma
separated. Every <endpoint>-rx-<time>.pcap (what the endpoint sent the bridge, after SRTP
decrypt) and <endpoint>-tx-<time>.pcap (what the bridge sent the endpoint, after SSRC rewriting,
before SRTP encrypt) there is read and then deleted, parsed or not.

Prints one JSON list on stdout, one entry per capture: endpoint id, rx or tx, capture number,
per SSRC the packet count, keyframes, sequence gaps and VP8 picture id jumps (a picture id that
is neither the last one nor the next, at a frame start), RTCP packets by the first packet type
of each compound, the RTCP feedback seen (PLI, FIR, NACK, BYE with their media SSRCs), and one
header row per video packet:
    [ms since the capture's first packet, ssrc, seq, rtp timestamp, picture id, flags]
flags: K keyframe start, S partition start, M marker, P padding only. No payload byte, no
capture time and no address (the writer's own are fake) is kept.
"""
import glob
import json
import os
import re
import struct
import sys

directory = sys.argv[1] if len(sys.argv) > 1 else '/tmp'
VP8 = {int(p) for p in (sys.argv[2] if len(sys.argv) > 2 else '100').split(',')}
HEADERS = 6000
LIST = 30
NAME = re.compile(r'^(.+)-(rx|tx)-(.+)\.pcap$')


def records(data):
    magic = data[:4]
    if magic in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1'):
        order = '<'
    elif magic in (b'\xa1\xb2\xc3\xd4', b'\xa1\xb2\x3c\x4d'):
        order = '>'
    else:
        raise ValueError('not a pcap file')
    nano = magic in (b'\x4d\x3c\xb2\xa1', b'\xa1\xb2\x3c\x4d')
    at = 24
    while at + 16 <= len(data):
        sec, frac, incl, _ = struct.unpack(order + 'IIII', data[at:at + 16])
        frame = data[at + 16:at + 16 + incl]
        at += 16 + incl
        if len(frame) < incl:
            break
        yield sec * 1000.0 + (frac / 1e6 if nano else frac / 1e3), frame


def udp_payload(frame):
    ip = frame[14:]
    if len(ip) < 20 or ip[0] >> 4 != 4 or ip[9] != 17:
        return None
    return ip[(ip[0] & 0x0f) * 4 + 8:]


def vp8(payload):
    """(picture id, bits, partition start, keyframe) from a VP8 payload descriptor."""
    if not payload:
        return None, 0, False, False
    b0 = payload[0]
    start = bool(b0 & 0x10) and (b0 & 0x07) == 0
    at = 1
    pid, bits = None, 0
    if b0 & 0x80 and len(payload) > 1:
        ext = payload[1]
        at = 2
        if ext & 0x80 and len(payload) > at:
            if payload[at] & 0x80 and len(payload) > at + 1:
                pid, bits = ((payload[at] & 0x7f) << 8) | payload[at + 1], 15
                at += 2
            else:
                pid, bits = payload[at] & 0x7f, 7
                at += 1
        if ext & 0x40:
            at += 1
        if ext & 0x20 or ext & 0x10:
            at += 1
    key = start and len(payload) > at and not payload[at] & 0x01
    return pid, bits, start, key


def rtcp(packet, ms, out):
    at = 0
    while at + 8 <= len(packet):
        fmt, pt = packet[at] & 0x1f, packet[at + 1]
        size = (struct.unpack('>H', packet[at + 2:at + 4])[0] + 1) * 4
        body = packet[at:at + size]
        if pt == 206 and fmt == 1 and len(body) >= 12:
            out.append([ms, 'pli', struct.unpack('>I', body[8:12])[0]])
        elif pt == 206 and fmt == 4:
            for k in range(12, len(body) - 7, 8):
                out.append([ms, 'fir', struct.unpack('>I', body[k:k + 4])[0]])
        elif pt == 205 and fmt == 1 and len(body) >= 12:
            out.append([ms, 'nack', struct.unpack('>I', body[8:12])[0], (len(body) - 12) // 4])
        elif pt == 203:
            for k in range(fmt):
                if len(body) >= 8 + 4 * k:
                    out.append([ms, 'bye', struct.unpack('>I', body[4 + 4 * k:8 + 4 * k])[0]])
        at += size


def parse(data):
    ssrcs, feedback, headers, rtcp_pts = {}, [], [], {}
    first, ms = None, 0
    for t, frame in records(data):
        p = udp_payload(frame)
        if not p or len(p) < 12 or p[0] >> 6 != 2:
            continue
        first = t if first is None else first
        ms = round(t - first, 1)
        if 192 <= p[1] <= 223:
            rtcp_pts[str(p[1])] = rtcp_pts.get(str(p[1]), 0) + 1
            if len(feedback) < 2000:
                rtcp(p, ms, feedback)
            continue
        pt, seq, ts, ssrc = p[1] & 0x7f, *struct.unpack('>HII', p[2:12])
        at = 12 + 4 * (p[0] & 0x0f)
        if p[0] & 0x10 and len(p) >= at + 4:
            at += 4 + 4 * struct.unpack('>H', p[at + 2:at + 4])[0]
        end = len(p) - (p[-1] if p[0] & 0x20 else 0)
        body = p[at:end] if end > at else b''
        s = ssrcs.setdefault(str(ssrc), {'pt': pt, 'packets': 0, 'keyframes': 0, 'paddingOnly': 0,
                                         'firstSeq': seq, 'lastSeq': seq, 'seqGaps': [], 'seqBackwards': 0,
                                         'pictureIds': None, 'pictureIdJumps': []})
        s['packets'] += 1
        if s['packets'] > 1:
            step = (seq - s['lastSeq']) & 0xffff
            if step > 0x8000:
                s['seqBackwards'] += 1
            elif step > 1 and len(s['seqGaps']) < LIST:
                s['seqGaps'].append([ms, s['lastSeq'], seq])
            if step < 0x8000:
                s['lastSeq'] = seq
        if pt not in VP8:
            continue
        flags = 'M' if p[1] & 0x80 else ''
        if not body:
            s['paddingOnly'] += 1
            flags += 'P'
            pid = None
        else:
            pid, bits, start, key = vp8(body)
            flags += ('S' if start else '') + ('K' if key else '')
            s['keyframes'] += key
            if pid is not None and start:
                last = s.get('_pid')
                if last is not None and pid not in (last, (last + 1) % (1 << bits)) and len(s['pictureIdJumps']) < LIST:
                    s['pictureIdJumps'].append([ms, last, pid, seq])
                s['_pid'] = pid
                s['pictureIds'] = [s['pictureIds'][0] if s['pictureIds'] else pid, pid]
        if len(headers) < HEADERS:
            headers.append([ms, ssrc, seq, ts, pid, flags])
    for s in ssrcs.values():
        s.pop('_pid', None)
    return {'spanMs': ms, 'ssrcs': ssrcs, 'rtcp': rtcp_pts, 'feedback': feedback,
            'headers': headers, 'headersCut': len(headers) >= HEADERS}


captures = []
for path in sorted(glob.glob(os.path.join(directory, '*.pcap'))):
    m = NAME.match(os.path.basename(path))
    if not m:
        continue
    endpoint, direction, _ = m.groups()
    entry = {'endpoint': endpoint, 'dir': direction,
             'capture': sum(1 for c in captures if c['endpoint'] == endpoint and c['dir'] == direction)}
    try:
        with open(path, 'rb') as f:
            entry.update(parse(f.read()))
    except Exception as e:  # a bad capture is reported, and deleted like any other
        entry['error'] = type(e).__name__
    finally:
        os.remove(path)
    captures.append(entry)
json.dump(captures, sys.stdout, separators=(',', ':'))
sys.stdout.write('\n')
