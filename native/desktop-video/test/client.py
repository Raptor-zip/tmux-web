"""ヘルパーを起動し、プロトコルを解釈して ack を返すテスト用クライアント。

rtt で往復遅延、bandwidth (byte/s) で回線の細さを、decode (秒) で 1 枚ずつの復号の遅さを模擬する。
"""
import json
import os
import queue
import struct
import subprocess
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BINARY = os.environ.get('TMUX_WEB_DESKTOP_VIDEO') or os.path.join(HERE, '..', 'build', 'desktop-video')


class Client:
    def __init__(self, display, *args, ack=True, rtt=0.0, bandwidth=None, decode=0.0, env=None):
        self.messages, self.frames, self.configs, self.cursors = [], [], [], []
        self.ack, self.rtt, self.bandwidth, self.decode = ack, rtt, bandwidth, decode
        self.stderr_text = b''
        self.framing_ok = True
        self.lock = threading.Lock()
        self.in_flight = self.max_in_flight = 0
        self.p = subprocess.Popen([BINARY, '--display', display, *map(str, args)], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**os.environ, **(env or {})})
        self.wire = queue.Queue()
        self.threads = [threading.Thread(target=t, daemon=True) for t in (self._read, self._deliver, self._errors)]
        for t in self.threads:
            t.start()

    def _errors(self):
        for line in self.p.stderr:
            self.stderr_text += line

    def _exact(self, n):
        data = b''
        while len(data) < n:
            part = self.p.stdout.read(n - len(data))
            if not part:
                if data:
                    self.framing_ok = False
                return None
            data += part
        return data

    def _read(self):
        while True:
            head = self._exact(4)
            if head is None:
                break
            body = self._exact(struct.unpack('>I', head)[0])
            if body is None:
                self.framing_ok = False
                break
            at = time.monotonic()
            with self.lock:
                if body[0] == 2:
                    self.in_flight += 1
                    self.max_in_flight = max(self.max_in_flight, self.in_flight)
                    seq, stamp = struct.unpack('>II', body[2:10])
                    self.frames.append({'at': at, 'key': body[1] & 1, 'seq': seq, 'stamp': stamp, 'data': body[10:],
                                        'latency': (int(at * 1000) - stamp) & 0xffffffff})
                elif body[0] == 1:
                    self.configs.append({**json.loads(body[1:]), 'before': len(self.frames)})
                elif body[0] == 3:
                    x, y, w, h = struct.unpack('>4H', body[1:9])
                    self.cursors.append({'hot': (x, y), 'w': w, 'h': h, 'rgba': body[9:]})
                else:
                    self.framing_ok = False
            self.wire.put((at, body))
        self.wire.put(None)

    def _deliver(self):
        free = decoded = 0
        while (item := self.wire.get()) is not None:
            at, body = item
            free = max(free, at) + (len(body) / self.bandwidth if self.bandwidth else 0)
            due = free + self.rtt
            if body[0] != 2 or not self.ack:
                continue
            if self.decode:
                due = decoded = max(decoded, due) + self.decode
            delay = due - time.monotonic()
            if self.rtt or self.bandwidth or self.decode:
                threading.Timer(max(0, delay), self._ack, [struct.unpack('>I', body[2:6])[0], time.monotonic()]).start()
            else:
                self._ack(struct.unpack('>I', body[2:6])[0], 0)

    def _ack(self, seq, _):
        with self.lock:
            self.in_flight -= 1
            if self.frames and seq <= self.frames[-1]['seq']:
                frame = self.frames[seq - self.frames[0]['seq']]
                frame['acked'] = time.monotonic()
        self.send(1, seq)

    def send(self, kind, value=0):
        try:
            self.p.stdin.write(struct.pack('>B3xI', kind, value))
            self.p.stdin.flush()
        except (BrokenPipeError, ValueError):
            pass

    def wait(self, test, timeout=5):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if test():
                return True
            time.sleep(0.005)
        return False

    def quiet(self, seconds=0.5, timeout=6):
        """フレームが seconds 秒途切れるまで待つ。"""
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            last = self.frames[-1]['at'] if self.frames else time.monotonic()
            if self.frames and time.monotonic() - last > seconds:
                return True
            time.sleep(0.02)
        return False

    def stream(self, start=0):
        return b''.join(f['data'] for f in self.frames[start:])

    def cpu(self):
        with open(f'/proc/{self.p.pid}/stat') as f:
            v = f.read().rsplit(')', 1)[1].split()
        return (int(v[11]) + int(v[12])) / os.sysconf('SC_CLK_TCK')

    def rss(self):
        with open(f'/proc/{self.p.pid}/statm') as f:
            return int(f.read().split()[1]) * os.sysconf('SC_PAGE_SIZE') / 1e6

    def close(self, timeout=5):
        try:
            self.p.stdin.close()
        except BrokenPipeError:
            pass
        try:
            code = self.p.wait(timeout)
        except subprocess.TimeoutExpired:
            self.p.kill()
            self.p.wait()
            code = 'timeout'
        for t in self.threads:
            t.join(2)
        return code
