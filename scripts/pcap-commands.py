#!/usr/bin/env python3
"""Print the commands the MyPlaceIQ app sent to the hub, from a packet capture.

    python3 scripts/pcap-commands.py capture.pcap [port]

Reads a classic .pcap (e.g. from `tcpdump -i rvi0 -w capture.pcap`), puts
the app->hub TCP streams on the hub's WebSocket port (default 8086) back
together, unmasks the WebSocket frames and prints each command. Polls
(GetFullDataEvent) are skipped. No dependencies beyond Python 3.

The HTTP handshake at the start of each connection carries the app's
client_id / password headers; this script never prints it, but the capture
file itself contains them, so don't share the .pcap.
"""
import json
from datetime import datetime
import struct
import sys
from collections import defaultdict


def packets(path):
    with open(path, 'rb') as f:
        data = f.read()
    magic = data[:4]
    if magic in (b'\xd4\xc3\xb2\xa1', b'\x4d\x3c\xb2\xa1'):
        end = '<'
    elif magic in (b'\xa1\xb2\xc3\xd4', b'\xa1\xb2\x3c\x4d'):
        end = '>'
    elif magic == b'\x0a\x0d\x0d\x0a':
        yield from pcapng_packets(data)
        return
    else:
        sys.exit('Not a pcap or pcapng file.')
    off = 24
    while off + 16 <= len(data):
        ts_sec, ts_frac, incl, _orig = struct.unpack(end + 'IIII', data[off:off + 16])
        off += 16
        yield ts_sec + ts_frac / 1e6, data[off:off + incl]
        off += incl


def pcapng_packets(data):
    """pcapng (what macOS tcpdump writes for rvi0). Timestamps assume the
    default microsecond resolution; they're only used for display/ordering."""
    off, end = 0, '<'
    while off + 12 <= len(data):
        btype = struct.unpack(end + 'I', data[off:off + 4])[0]
        if data[off:off + 4] == b'\x0a\x0d\x0d\x0a':  # section header: sets byte order
            end = '<' if data[off + 8:off + 12] == b'\x4d\x3c\x2b\x1a' else '>'
            btype = 0x0A0D0D0A
        blen = struct.unpack(end + 'I', data[off + 4:off + 8])[0]
        if blen < 12:
            break
        body = data[off + 8:off + blen - 4]
        if btype == 6 and len(body) >= 20:  # enhanced packet block
            _iface, ts_hi, ts_lo, caplen, _orig = struct.unpack(end + 'IIIII', body[:20])
            yield ((ts_hi << 32) | ts_lo) / 1e6, body[20:20 + caplen]
        elif btype == 3 and len(body) >= 4:  # simple packet block
            yield 0.0, body[4:]
        off += blen


def find_ipv4_tcp(pkt):
    """Locate the IPv4/TCP header regardless of link-layer header (rvi0 adds its own)."""
    for i in range(0, min(len(pkt) - 20, 256)):
        b = pkt[i]
        if b >> 4 != 4 or (b & 0xF) < 5 or pkt[i + 9] != 6:
            continue
        total = struct.unpack('>H', pkt[i + 2:i + 4])[0]
        if total < 40 or i + total > len(pkt) or total < len(pkt) - i - 64:
            continue
        ihl = (b & 0xF) * 4
        tcp = pkt[i + ihl:i + total]
        if len(tcp) < 20:
            continue
        src, dst = pkt[i + 12:i + 16], pkt[i + 16:i + 20]
        sport, dport, seq = struct.unpack('>HHI', tcp[:8])
        doff = (tcp[12] >> 4) * 4
        return src, dst, sport, dport, seq, tcp[doff:]
    return None


def ws_frames(buf):
    i = 0
    while i + 2 <= len(buf):
        b0, b1 = buf[i], buf[i + 1]
        opcode, masked, n = b0 & 0xF, b1 & 0x80, b1 & 0x7F
        j = i + 2
        if n == 126:
            n = struct.unpack('>H', buf[j:j + 2])[0]; j += 2
        elif n == 127:
            n = struct.unpack('>Q', buf[j:j + 8])[0]; j += 8
        key = buf[j:j + 4] if masked else b'\0\0\0\0'
        if masked:
            j += 4
        if j + n > len(buf):
            return  # incomplete (capture ended mid-frame)
        payload = bytes(c ^ key[k % 4] for k, c in enumerate(buf[j:j + n]))
        yield opcode, payload
        i = j + n


def stamp(ts):
    return datetime.fromtimestamp(ts).strftime('%H:%M:%S')


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    port = int(sys.argv[2]) if len(sys.argv) > 2 else 8086
    streams = defaultdict(dict)  # (src, sport) -> {seq: (ts, payload)}
    for ts, pkt in packets(sys.argv[1]):
        hit = find_ipv4_tcp(pkt)
        if not hit:
            continue
        src, _dst, sport, dport, seq, payload = hit
        if dport == port and payload:
            streams[(src, sport)].setdefault(seq, (ts, payload))

    found = 0
    for key in sorted(streams, key=lambda k: min(t for t, _ in streams[k].values())):
        segs = sorted(streams[key].items())
        start_ts = segs[0][1][0]
        buf, nxt = b'', None
        for seq, (_ts, p) in segs:
            end = seq + len(p)
            if nxt is not None:
                if end <= nxt:
                    continue  # retransmit of data we already have
                p = p[max(0, nxt - seq):]
            buf += p
            nxt = end
        hdr_end = buf.find(b'\r\n\r\n')
        if not buf.startswith(b'GET') or hdr_end < 0:
            continue
        for opcode, payload in ws_frames(buf[hdr_end + 4:]):
            if opcode != 1:
                continue
            text = payload.decode('utf-8', 'replace')
            try:
                body = json.loads(json.loads(text)['body'])
                cmds = body.get('commands', [])
            except (ValueError, KeyError, TypeError):
                print(f'[{stamp(start_ts)}] (unparsed) {text}')
                continue
            cmds = [c for c in cmds if c.get('__type') != 'GetFullDataEvent']
            for c in cmds:
                c.pop('replyUuid', None)
                found += 1
                print(f'[{stamp(start_ts)}] {json.dumps(c)}')
    if not found:
        print('No commands found. Check the phone was on the same Wi-Fi as the hub and that '
              f'the capture includes traffic to port {port}.')


if __name__ == '__main__':
    main()
