#!/usr/bin/env python3
"""desktop-video の結合テスト。Xvfb に描いた画面を対象にし、実際の画面には触れない。

  make && python3 test/test_desktop_video.py -v

環境変数: XVFB (Xvfb の場所), TMUX_WEB_DESKTOP_VIDEO (対象の実行ファイル),
          ENCODERS (例 "vaapi,x264"。省略時は --probe に通ったものすべて)
ffmpeg / ffprobe / xrandr / cc が必要。
"""
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from client import BINARY, Client  # noqa: E402
from xdraw import Canvas  # noqa: E402

XVFB = os.environ.get('XVFB', 'Xvfb')


def probe(*args):
    p = subprocess.run([BINARY, '--probe', *args], capture_output=True, timeout=15)
    return p.returncode, json.loads(p.stdout)


ENCODERS = os.environ['ENCODERS'].split(',') if os.environ.get('ENCODERS') else [
    e for e in ('vaapi', 'nvenc', 'x264') if probe('--encoder', e)[1]['ok']]


class Screen:
    def __init__(self, w, h):
        self.w, self.h = w, h
        for n in range(220, 400):
            if os.path.exists(f'/tmp/.X{n}-lock') or os.path.exists(f'/tmp/.X11-unix/X{n}'):
                continue
            self.p = subprocess.Popen([XVFB, f':{n}', '-screen', '0', f'{w}x{h}x24', '-nolisten', 'tcp', '-noreset'],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(200):
                if self.p.poll() is not None or os.path.exists(f'/tmp/.X11-unix/X{n}'):
                    break
                time.sleep(0.02)
            time.sleep(0.1)
            if self.p.poll() is None:
                self.name = f':{n}'
                self.canvas = Canvas(self.name)
                return
        raise RuntimeError('Xvfb を起動できません')

    def close(self):
        if self.p.poll() is None:
            self.p.terminate()
            self.p.wait(5)


def decode(client, start=0):
    """復号し、[(幅, 高さ)...] と最後のフレームの RGB を返す。"""
    data = client.stream(start)
    info = subprocess.run(['ffprobe', '-v', 'error', '-f', 'h264', '-i', '-', '-show_entries', 'frame=width,height,pict_type',
                           '-of', 'json'], input=data, capture_output=True, timeout=60)
    if info.stderr:
        raise AssertionError(info.stderr.decode())
    frames = json.loads(info.stdout)['frames']
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'h264', '-i', '-', '-vf', 'scale=out_range=pc', '-f', 'rawvideo',
                          '-pix_fmt', 'rgb24', '-'], input=data, capture_output=True, timeout=60).stdout
    size = frames[-1]['width'] * frames[-1]['height'] * 3
    return frames, raw[-size:]


class Base(unittest.TestCase):
    size = (1280, 720)

    def setUp(self):
        self.screen = Screen(*self.size)
        self.canvas = self.screen.canvas
        self.addCleanup(self.screen.close)

    def client(self, *args, **options):
        c = Client(self.screen.name, *args, **options)
        self.addCleanup(c.close)
        return c

    def animate(self, seconds, full=False, fps=60):
        """指定秒数だけ描き続ける。"""
        end, n = time.monotonic() + seconds, 0
        while time.monotonic() < end:
            if full:
                self.canvas.desk(self.screen.w, self.screen.h, n)
            else:
                self.canvas.rect(n * 0x10305 & 0xffffff, n * 7 % 800, 200, 200, 150)
            n += 1
            time.sleep(1 / fps)

    def pixel(self, client, raw, x, y):
        w = client.configs[-1]['width']
        return tuple(raw[(y * w + x) * 3:(y * w + x) * 3 + 3])

    def near(self, a, b, tolerance=12):
        self.assertTrue(all(abs(i - j) <= tolerance for i, j in zip(a, b)), f'{a} != {b}')


class Arguments(unittest.TestCase):
    def test_probe(self):
        code, result = probe()
        self.assertEqual((code, result['ok']), (0, True))
        self.assertIn(result['encoder'], ('h264_vaapi', 'h264_nvenc', 'libx264'))

    def test_rejects_bad_arguments(self):
        for args in ([], ['--display'], ['--display', ':1', '--scale', '2'], ['--display', ':1', '--interval', '0'],
                     ['--display', ':1', '--quality', '10'], ['--display', ':1', '--quality', '-1'], ['--display', ''], ['--what']):
            p = subprocess.run([BINARY, *args], stdin=subprocess.DEVNULL, capture_output=True, timeout=5)
            self.assertEqual((p.returncode, p.stdout), (2, b''), args)

    def test_missing_display(self):
        p = subprocess.run([BINARY, '--display', ':19999'], stdin=subprocess.PIPE, capture_output=True, timeout=5)
        self.assertEqual((p.returncode, p.stdout), (1, b''))


class Flow(unittest.TestCase):
    """送信枠とレートの制御だけを、時計と回線を模擬して確かめる（test/flow_sim.c）。"""
    @classmethod
    def setUpClass(cls):
        here = os.path.dirname(os.path.abspath(__file__))
        cls.temp = tempfile.TemporaryDirectory()
        cls.binary = os.path.join(cls.temp.name, 'flow_sim')
        subprocess.run([os.environ.get('CC', 'cc'), '-O1', '-std=gnu11', '-Wall', '-Wextra', os.path.join(here, 'flow_sim.c'),
                        os.path.join(here, '..', 'flow.c'), '-lm', '-o', cls.binary], check=True)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def sim(self, **options):
        """1 秒ごとの {fps, worst, mean, window, factor}。"""
        out = subprocess.run([self.binary, *(f'{k}={v}' for k, v in options.items())], capture_output=True, check=True, timeout=30).stdout
        return [dict(zip(('fps', 'worst', 'mean', 'window', 'factor'), map(float, line.split()[1:]))) for line in out.decode().splitlines()]

    def test_narrow_link_does_not_queue_at_start(self):
        # 最初のキーフレーム 107 KB だけで 2 Mbps なら 0.47 秒かかる。それを超えて溜めない。
        for mbps, limit in ((2, 520), (5, 260), (10, 160)):
            with self.subTest(mbps=mbps):
                seconds = self.sim(mbps=mbps, rtt=40)
                self.assertLess(max(s['worst'] for s in seconds), limit)
                self.assertLess(seconds[-1]['mean'], 160)

    def test_latency_does_not_ratchet_up(self):
        for options in (dict(mbps=2), dict(mbps=1, floor=6000)):
            with self.subTest(options):
                seconds = self.sim(seconds=90, **options)
                self.assertLess(max(s['mean'] for s in seconds[30:]), 170)
                self.assertGreater(min(s['fps'] for s in seconds[30:]), 11)

    def test_slow_decoder_keeps_quality(self):
        for decode in (20, 33, 40):
            with self.subTest(decode=decode):
                seconds = self.sim(mbps=1000, rtt=0.5, decode=decode)
                self.assertEqual({s['factor'] for s in seconds[2:]}, {1.0})
                self.assertLess(max(s['worst'] for s in seconds[2:]), decode * 3.2)
                self.assertGreater(min(s['fps'] for s in seconds[2:]), 1000 / decode - 3)

    def test_slow_updates_are_not_a_slow_link(self):
        seconds = self.sim(mbps=100, rtt=200, quiet=6)
        self.assertGreater(seconds[6]['fps'], 48)
        self.assertGreater(seconds[7]['fps'], 57)

    def test_fast_link_and_changes_keep_the_frame_rate(self):
        for options in (dict(mbps=100), dict(mbps=100, rtt=200), dict(mbps=30, rtt=80, jitter=20), dict(mbps=1000, rtt=5, jitter=30)):
            with self.subTest(options):
                seconds = self.sim(**options)
                self.assertGreater(min(s['fps'] for s in seconds[1:]), 55)
                self.assertEqual(seconds[-1]['factor'], 1)
        # 途中で経路が遠くなっても、すぐ測り直して元の速さに戻る。
        seconds = self.sim(mbps=1000, rtt=80, slower_at=5, slower=60, seconds=12)
        self.assertGreater(min(s['fps'] for s in seconds[8:]), 55)


class Stream(Base):
    def test_each_encoder(self):
        for encoder in ENCODERS:
            with self.subTest(encoder):
                self.canvas.desk(*self.size)
                self.canvas.rect(0x336699, 0, 0, 200, 200)
                c = self.client('--encoder', encoder, '--interval', 16)
                self.assertTrue(c.wait(lambda: c.frames))
                self.animate(1)
                self.canvas.rect(0xffcc00, 600, 400, 200, 200)
                self.assertTrue(c.quiet())
                # 静止画面では何も送らず、CPU も使わない。
                count, cpu = len(c.frames), c.cpu()
                time.sleep(1.5)
                self.assertEqual(len(c.frames), count)
                self.assertLess(c.cpu() - cpu, 0.03)
                self.assertEqual(c.close(), 0)
                self.assertTrue(c.framing_ok)
                self.assertEqual(c.configs[0]['before'], 0)
                self.assertEqual(len(c.configs), 1)
                self.assertRegex(c.configs[0]['codec'], r'^avc1\.[0-9A-F]{6}$')
                self.assertEqual({k: c.configs[0][k] for k in ('width', 'height', 'sourceWidth', 'sourceHeight')},
                                 dict(width=1280, height=720, sourceWidth=1280, sourceHeight=720))
                self.assertEqual([f['seq'] for f in c.frames], list(range(1, len(c.frames) + 1)))
                self.assertTrue(c.frames[0]['key'])
                self.assertEqual(sum(f['key'] for f in c.frames), 1)
                frames, raw = decode(c)
                self.assertEqual(len(frames), len(c.frames))
                self.assertNotIn('B', {f['pict_type'] for f in frames})
                self.near(self.pixel(c, raw, 100, 100), (0x33, 0x66, 0x99))
                self.near(self.pixel(c, raw, 700, 500), (0xff, 0xcc, 0x00))
                self.check_headers(c)

    def check_headers(self, c):
        """並べ替え 0 と色の情報が SPS に入っている（ないと復号器がフレームを溜める）。"""
        text = subprocess.run(['ffmpeg', '-v', 'verbose', '-f', 'h264', '-i', '-', '-c', 'copy', '-bsf:v', 'trace_headers',
                               '-frames:v', '1', '-f', 'null', '-'], input=c.stream(), capture_output=True, timeout=60).stderr.decode()
        value = lambda name: [int(v) for v in re.findall(rf'\b{name}\b.* = (\d+)', text)]
        self.assertEqual(value('max_num_reorder_frames')[:1], [0])
        self.assertEqual(value('video_full_range_flag')[:1], [0])
        self.assertIn(value('matrix_coefficients')[0], (1, 5))
        profile, level = value('profile_idc')[0], value('level_idc')[0]
        self.assertEqual((c.configs[0]['codec'][5:7], c.configs[0]['codec'][9:]), (f'{profile:02X}', f'{level:02X}'))

    def test_thin_coloured_lines(self):
        """色は縦横半分の解像度になるが、1px の線が行の位置によって灰色になったり消えたりしない。"""
        for encoder in ENCODERS:
            with self.subTest(encoder):
                self.canvas.rect(0xffffff, 0, 0, *self.size)
                for y in (240, 301):
                    self.canvas.rect(0xff0000, 0, y, self.size[0], 1)
                c = self.client('--encoder', encoder, '--quality', 9)
                self.assertTrue(c.quiet())
                self.assertEqual(c.close(), 0)
                raw = decode(c)[1]
                lines = [self.pixel(c, raw, 100, y) for y in (240, 301)]
                for red, green, _ in lines:
                    self.assertGreater(red - green, 60, lines)
                self.near(*lines, tolerance=25)

    def test_scale(self):
        for encoder in ENCODERS:
            for scale, size in (('0.5', (640, 360)), ('0.75', (960, 540))):
                with self.subTest(encoder=encoder, scale=scale):
                    self.canvas.rect(0x336699, 0, 0, 1280, 720)
                    c = self.client('--encoder', encoder, '--scale', scale)
                    self.assertTrue(c.quiet())
                    c.close()
                    self.assertEqual((c.configs[0]['width'], c.configs[0]['height'], c.configs[0]['sourceWidth']), (*size, 1280))
                    frames, raw = decode(c)
                    self.assertEqual((frames[0]['width'], frames[0]['height']), size)
                    self.near(self.pixel(c, raw, 300, 200), (0x33, 0x66, 0x99))

    def test_identical_redraw_is_not_sent(self):
        self.canvas.rect(0x336699, 0, 0, 300, 300)
        c = self.client('--interval', 16)
        self.assertTrue(c.quiet())
        count = len(c.frames)
        for _ in range(30):
            self.canvas.rect(0x336699, 0, 0, 300, 300)
            time.sleep(0.02)
        self.assertEqual(len(c.frames), count)
        self.canvas.rect(0x336698, 0, 0, 300, 300)
        self.assertTrue(c.wait(lambda: len(c.frames) > count))

    def test_first_change_is_immediate(self):
        c = self.client('--interval', 100)
        self.assertTrue(c.quiet())
        for n in range(5):
            count, at = len(c.frames), time.monotonic()
            self.canvas.rect(0x101010 * (n + 1), 100, 100, 100, 100)
            self.assertTrue(c.wait(lambda: len(c.frames) > count))
            self.assertLess(c.frames[count]['at'] - at, 0.04)
            c.quiet(0.3)

    def test_without_shm(self):
        self.canvas.rect(0x336699, 0, 0, 1280, 720)
        c = self.client(env={'DESKTOP_VIDEO_NO_SHM': '1'})
        self.assertTrue(c.quiet())
        self.assertEqual(c.close(), 0)
        self.near(self.pixel(c, decode(c)[1], 300, 200), (0x33, 0x66, 0x99))

    def test_cursor(self):
        c = self.client()
        self.assertTrue(c.wait(lambda: c.cursors and c.frames))
        first = c.cursors[-1]
        self.assertEqual(len(first['rgba']), first['w'] * first['h'] * 4)
        for shape in (68, 34, 68):  # left_ptr, crosshair
            count = len(c.cursors)
            self.canvas.cursor(shape)
            self.assertTrue(c.wait(lambda: len(c.cursors) > count))
        last = c.cursors[-1]
        self.assertGreater(last['w'], 0)
        self.assertLess(last['hot'][0], last['w'])
        self.assertTrue(any(last['rgba'][3::4]))

    def test_memory_is_stable(self):
        c = self.client('--interval', 16)
        self.animate(2, full=True)
        before = c.rss()
        self.animate(5, full=True)
        self.assertLess(c.rss() - before, 6)


class Odd(Base):
    size = (1367, 771)

    def test_odd_size(self):
        for encoder in ENCODERS:
            for scale in ('1', '0.75'):
                with self.subTest(encoder=encoder, scale=scale):
                    self.canvas.rect(0x336699, 0, 0, *self.size)
                    c = self.client('--encoder', encoder, '--scale', scale)
                    self.assertTrue(c.quiet())
                    self.canvas.rect(0xffcc00, 700, 0, 667, 771)
                    c.wait(lambda: False, 0.1)
                    self.assertTrue(c.quiet())
                    self.assertEqual(c.close(), 0)
                    config = c.configs[0]
                    self.assertEqual((config['sourceWidth'], config['sourceHeight']), self.size)
                    self.assertEqual((config['width'] % 2, config['height'] % 2), (0, 0))
                    frames, raw = decode(c)
                    self.assertEqual((frames[0]['width'], frames[0]['height']), (config['width'], config['height']))
                    self.near(self.pixel(c, raw, 20, config['height'] - 1), (0x33, 0x66, 0x99))
                    self.near(self.pixel(c, raw, config['width'] - 1, 5), (0xff, 0xcc, 0x00))


class Large(Base):
    """GPU の H.264 の上限（1 辺 4096）を超える 5K の画面。"""
    size = (5120, 2880)

    def test_partial_updates(self):
        spots = [(0x3366cc, 40, 60), (0xcc3333, 2500, 1400), (0x33aa55, 4900, 90), (0xddbb22, 4960, 2700)]
        for encoder in ENCODERS:
            for scale, size in (('1', (3840, 2160)), ('0.75', (3840, 2160)), ('0.5', (2560, 1440))):
                with self.subTest(encoder=encoder, scale=scale):
                    self.canvas.rect(0x202428, 0, 0, *self.size)
                    c = self.client('--encoder', encoder, '--scale', scale, '--interval', 16)
                    self.assertTrue(c.quiet(), c.stderr_text)
                    for spot in spots:
                        self.canvas.rect(*spot, 120, 90)
                        c.wait(lambda: False, 0.05)
                    self.assertTrue(c.quiet())
                    self.assertEqual(c.close(), 0)
                    self.assertEqual((c.configs[0]['width'], c.configs[0]['height'], c.configs[0]['sourceWidth']), (*size, 5120))
                    _, raw = decode(c)
                    k = size[0] / 5120
                    for color, x, y in spots:
                        rgb = (color >> 16, color >> 8 & 255, color & 255)
                        self.near(self.pixel(c, raw, int((x + 60) * k), int((y + 45) * k)), rgb, 16)
                        self.near(self.pixel(c, raw, int((x + 60) * k), int((y - 30) * k)), (0x20, 0x24, 0x28), 16)

    def test_own_work_is_not_congestion(self):
        """1 枚の処理が更新間隔より長くても、回線の混雑とみなして画質を下げない。"""
        c = self.client('--interval', 16, '--scale', '0.5', '--stats')
        self.assertTrue(c.quiet())
        self.animate(4, full=True, fps=30)
        self.assertEqual(c.close(), 0)
        self.assertNotIn(b' factor ', c.stderr_text)


class Resize(Base):
    def test_resize(self):
        c = self.client('--interval', 16)
        self.assertTrue(c.quiet())
        env = {**os.environ, 'DISPLAY': self.screen.name}
        subprocess.run(['xrandr', '--newmode', 'small', '60', '901', '902', '903', '904', '601', '602', '603', '604'], env=env, check=True)
        subprocess.run(['xrandr', '--addmode', 'screen', 'small'], env=env, check=True)
        subprocess.run(['xrandr', '--output', 'screen', '--mode', 'small'], env=env, check=True)
        self.assertTrue(c.wait(lambda: len(c.configs) == 2), c.stderr_text)
        self.assertEqual((c.configs[1]['sourceWidth'], c.configs[1]['sourceHeight']), (901, 601))
        start = c.configs[1]['before']
        self.canvas.rect(0x336699, 0, 0, 901, 601)
        self.assertTrue(c.wait(lambda: len(c.frames) > start + 1))
        self.assertTrue(c.quiet())
        self.assertTrue(c.frames[start]['key'])
        self.assertEqual(c.close(), 0)
        frames, raw = decode(c, start)
        self.assertEqual((frames[0]['width'], frames[0]['height']), (900, 600))
        self.near(self.pixel(c, raw, 880, 580), (0x33, 0x66, 0x99))


class Control(Base):
    def test_window_without_ack(self):
        c = self.client('--interval', 16, ack=False)
        self.animate(0.8)
        self.assertLessEqual(len(c.frames), 4)
        self.assertGreaterEqual(len(c.frames), 2)
        # ack が消えても止まりきらず、少しずつ送って復帰できる。
        count = len(c.frames)
        self.animate(3)
        self.assertGreater(len(c.frames), count)
        self.assertLess(len(c.frames), count + 6)
        c.ack = True
        c.send(1, c.frames[-1]['seq'])
        count = len(c.frames)
        self.animate(0.5)
        self.assertGreater(len(c.frames), count + 15)

    def test_long_round_trip_keeps_frame_rate(self):
        c = self.client('--interval', 16, rtt=0.08)
        self.animate(1.5)
        count, at = len(c.frames), time.monotonic()
        self.animate(3, fps=100)
        rate = (len(c.frames) - count) / (time.monotonic() - at)
        self.assertGreater(rate, 50)
        self.assertLessEqual(c.max_in_flight, 10)

    def test_narrow_link_does_not_build_a_queue(self):
        c = self.client('--interval', 16, '--quality', 9, '--stats', rtt=0.02, bandwidth=600_000)
        self.assertTrue(c.wait(lambda: c.frames))
        self.animate(5, full=True)
        late = [f['acked'] - f['at'] for f in c.frames if 'acked' in f and f['at'] > time.monotonic() - 1.5]
        self.assertGreater(len(late), 10, c.stderr_text[-2000:])
        self.assertLess(sorted(late)[len(late) // 2], 0.35)
        self.assertIn(b'\nrate ', c.stderr_text)
        self.assertTrue(c.quiet(timeout=15))

    def test_narrow_link_starts_without_a_queue(self):
        c = self.client('--interval', 16, '--stats', rtt=0.04, bandwidth=250_000)
        self.animate(4, full=True)
        late = [f['acked'] - f['at'] for f in c.frames if 'acked' in f and f['seq'] > 1]
        self.assertGreater(len(late), 20, c.stderr_text[-2000:])
        # 最初の数枚は大きく、1 枚で 0.3 秒ほどかかる。それが何枚も溜まらないこと。
        self.assertLess(max(late), 1, c.stderr_text[-3000:])

    def test_slow_decoder_keeps_the_rate(self):
        c = self.client('--interval', 16, '--stats', decode=0.035)
        self.animate(5, full=True)
        rates = re.findall(rb'^rate \d+ factor ([\d.]+)', c.stderr_text, re.M)
        self.assertTrue(not rates or float(rates[-1]) == 1, rates)
        late = sorted(f['acked'] - f['at'] for f in c.frames if 'acked' in f and f['at'] > time.monotonic() - 2)
        self.assertLess(late[len(late) // 2], 0.1)

    @unittest.skipUnless('vaapi' in ENCODERS, 'VAAPI がない')
    def test_reopened_encoder_starts_with_config_and_key(self):
        """QP を指定できない VAAPI では、レート変更のたびに開き直す。"""
        c = self.client('--encoder', 'vaapi', '--interval', 16, rtt=0.02, bandwidth=400_000, env={'DESKTOP_VIDEO_NO_QP': '1'})
        self.assertTrue(c.wait(lambda: c.frames))
        self.animate(4, full=True)
        self.assertTrue(c.quiet(timeout=15))
        self.assertEqual(c.close(), 0)
        self.assertGreater(len(c.configs), 1)
        keys = [i for i, f in enumerate(c.frames) if f['key']]
        self.assertEqual(keys, [config['before'] for config in c.configs])
        self.assertEqual(len(decode(c)[0]), len(c.frames))

    def test_keyframe_request_and_pause(self):
        c = self.client('--interval', 16)
        self.assertTrue(c.quiet())
        count = len(c.frames)
        c.send(2)
        self.assertTrue(c.wait(lambda: len(c.frames) > count, 1))
        self.assertTrue(c.frames[count]['key'])
        c.quiet()
        c.send(3, 1)
        time.sleep(0.05)
        count = len(c.frames)
        self.animate(0.5)
        self.assertEqual(len(c.frames), count)
        c.send(3, 0)
        self.assertTrue(c.wait(lambda: len(c.frames) > count, 1))
        self.assertTrue(c.frames[count]['key'])
        self.assertEqual(c.close(), 0)
        self.assertEqual(len(decode(c)[0]), len(c.frames))

    def test_bad_control_is_ignored(self):
        c = self.client('--interval', 16)
        self.assertTrue(c.quiet())
        for kind, value in ((0, 0), (9, 1), (1, 0xffffffff), (1, 0), (1, 999)):
            c.send(kind, value)
        c.p.stdin.write(b'\2\0\0')  # 分割された記録
        c.p.stdin.flush()
        time.sleep(0.05)
        count = len(c.frames)
        c.p.stdin.write(b'\0\0\0\0\0')
        c.p.stdin.flush()
        self.assertTrue(c.wait(lambda: len(c.frames) > count, 1))
        self.assertTrue(c.frames[count]['key'])

    def test_blocked_stdout_keeps_framing(self):
        """読み手が止まっても区切りが壊れず、再開後は最新の画面が届く。"""
        p = subprocess.Popen([BINARY, '--display', self.screen.name, '--interval', '16', '--quality', '9'],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        self.addCleanup(lambda: p.poll() is None and p.kill())
        self.animate(1, full=True)
        data = bytearray()
        reader = threading.Thread(target=lambda: data.extend(p.stdout.read()))
        reader.start()
        self.canvas.rect(0x336699, 0, 0, 1280, 720)
        for seq in range(1, 60):
            p.stdin.write(b'\1\0\0\0' + seq.to_bytes(4, 'big'))
            p.stdin.flush()
            time.sleep(0.03)
        p.stdin.close()
        self.assertEqual(p.wait(5), 0)
        reader.join(5)
        kinds, stream, at = [], b'', 0
        while at < len(data):
            n = int.from_bytes(data[at:at + 4], 'big')
            body = bytes(data[at + 4:at + 4 + n])
            self.assertEqual(len(body), n)
            kinds.append(body[0])
            if body[0] == 2:
                stream += body[10:]
            at += 4 + n
        self.assertLessEqual(set(kinds), {1, 2, 3})
        self.assertLess(kinds.count(2), 30)
        raw = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'h264', '-i', '-', '-vf', 'scale=out_range=pc', '-f', 'rawvideo',
                              '-pix_fmt', 'rgb24', '-'], input=stream, capture_output=True, timeout=30).stdout
        self.near(tuple(raw[-3:]), (0x33, 0x66, 0x99))


class Exit(Base):
    def test_eof_and_sigterm(self):
        for encoder in ENCODERS:
            with self.subTest(encoder):
                c = self.client('--encoder', encoder)
                self.assertTrue(c.wait(lambda: c.frames))
                self.assertEqual(c.close(2), 0)
                c = self.client('--encoder', encoder)
                self.assertTrue(c.wait(lambda: c.frames))
                c.p.send_signal(signal.SIGTERM)
                self.assertEqual(c.p.wait(2), 0)

    def test_reader_goes_away(self):
        p = subprocess.Popen([BINARY, '--display', self.screen.name], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        time.sleep(0.5)
        p.stdout.close()
        self.assertEqual(p.wait(3), 0)
        p.stdin.close()

    def test_x_server_death(self):
        c = self.client()
        self.assertTrue(c.quiet())
        self.screen.p.terminate()
        self.screen.p.wait(5)
        self.assertEqual(c.p.wait(3), 3)


if __name__ == '__main__':
    unittest.main(warnings='ignore')
