"""benchmark-desktop.mjs 用。Chrome を開いた仮想画面へキーを送り、その画面に出た画素を読む。

使い方: benchmark-desktop-screen.py <DISPLAY> <帯を読む Y 座標>
stdin の 1 行ごとに測って JSON を 1 行返す: `keys <回数>` / `frames <ミリ秒>`
"""
import ctypes as C
import json
import random
import sys
import time

x11, xtst = C.CDLL('libX11.so.6'), C.CDLL('libXtst.so.6')
P, U, I = C.c_void_p, C.c_ulong, C.c_int
for lib, name, result, args in [
    (x11, 'XOpenDisplay', P, [C.c_char_p]), (x11, 'XDefaultRootWindow', U, [P]), (x11, 'XSync', I, [P, I]),
    (x11, 'XKeysymToKeycode', C.c_ubyte, [P, U]), (x11, 'XDestroyImage', I, [P]),
    (x11, 'XGetImage', P, [P, U, I, I, C.c_uint, C.c_uint, U, I]),
    (x11, 'XQueryTree', I, [P, U, C.POINTER(U), C.POINTER(U), C.POINTER(C.POINTER(U)), C.POINTER(C.c_uint)]),
    (x11, 'XSetInputFocus', I, [P, U, I, U]), (x11, 'XSetErrorHandler', P, [P]),
    (xtst, 'XTestFakeKeyEvent', I, [P, C.c_uint, I, U]), (xtst, 'XTestFakeButtonEvent', I, [P, C.c_uint, I, U]),
    (xtst, 'XTestFakeMotionEvent', I, [P, I, I, I, U]),
]:
    f = getattr(lib, name)
    f.restype, f.argtypes = result, args

on_error = C.CFUNCTYPE(I, P, P)(lambda _d, _e: 0)
x11.XSetErrorHandler(C.cast(on_error, P))
d = x11.XOpenDisplay(sys.argv[1].encode())
if not d:
    sys.exit('X に接続できません')
root, top = x11.XDefaultRootWindow(d), int(sys.argv[2])


def strip():
    """上端の帯 9 マスの中央を読む。(キーの色が赤か, 場面の描画回数)"""
    image = x11.XGetImage(d, root, 0, top, 900, 1, 0xffffffff, 2)
    data = C.cast(C.cast(image + 16, C.POINTER(P))[0], C.POINTER(C.c_ubyte))
    cells = [(data[(50 + i * 100) * 4 + 2], data[(50 + i * 100) * 4]) for i in range(9)]
    x11.XDestroyImage(image)
    return cells[0][0] > cells[0][1], sum((cells[i + 1][0] > 128) << i for i in range(8))


def focus():
    # ウィンドウマネージャーがいないので、クリックに加えて入力先を明示する
    xtst.XTestFakeMotionEvent(d, 0, 900, top + 400, 0)
    xtst.XTestFakeButtonEvent(d, 1, 1, 0)
    xtst.XTestFakeButtonEvent(d, 1, 0, 0)
    x11.XSync(d, 0)
    a, b, windows, n = U(), U(), C.POINTER(U)(), C.c_uint()
    x11.XQueryTree(d, root, a, b, windows, n)
    for i in range(n.value):
        x11.XSetInputFocus(d, windows[i], 2, 0)
    x11.XSync(d, 0)
    time.sleep(0.5)


def keys(samples):
    code, times = x11.XKeysymToKeycode(d, 0x61), []
    focus()
    for _ in range(samples):
        before, start = strip()[0], time.monotonic()
        xtst.XTestFakeKeyEvent(d, code, 1, 0)
        xtst.XTestFakeKeyEvent(d, code, 0, 0)
        x11.XSync(d, 0)
        while strip()[0] == before:
            if time.monotonic() - start > 5:
                return {'error': '5 秒以上、画面が変わりません'}
            time.sleep(0.0003)
        times.append((time.monotonic() - start) * 1000)
        # 画面の更新と周期が揃わないようにずらす
        time.sleep(0.06 + random.random() * 0.04)
    times.sort()
    at = lambda ratio: round(times[min(samples - 1, int(samples * ratio))], 1)
    return {'samples': samples, 'medianMs': at(0.5), 'p95Ms': at(0.95), 'maxMs': at(1)}


def frames(ms):
    """画面に出た絵の種類の数。場面の更新の速さが上限"""
    start, last, count = time.monotonic(), strip()[1], 0
    while (now := time.monotonic()) - start < ms / 1000:
        counter = strip()[1]
        if counter != last:
            last, count = counter, count + 1
        time.sleep(0.003)
    return {'fps': round(count / (now - start), 1)}


for line in sys.stdin:
    command, value = line.split()
    print(json.dumps({'keys': keys, 'frames': frames}[command](int(value)), ensure_ascii=False), flush=True)
