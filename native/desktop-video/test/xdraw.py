"""テスト用に X11 へ描く最小限の Xlib ラッパー（ctypes）。"""
import ctypes as C

X = C.CDLL('libX11.so.6')
P, U, I, S = C.c_void_p, C.c_ulong, C.c_int, C.c_char_p
for name, result, args in [
    ('XOpenDisplay', P, [S]), ('XDefaultRootWindow', U, [P]), ('XCreateGC', P, [P, U, U, P]),
    ('XSetForeground', I, [P, P, U]), ('XFillRectangle', I, [P, U, P, I, I, C.c_uint, C.c_uint]),
    ('XDrawString', I, [P, U, P, I, I, S, I]), ('XLoadFont', U, [P, S]), ('XSetFont', I, [P, P, U]),
    ('XSync', I, [P, I]), ('XCreateFontCursor', U, [P, C.c_uint]), ('XDefineCursor', I, [P, U, U]),
    ('XCloseDisplay', I, [P]),
]:
    f = getattr(X, name)
    f.restype, f.argtypes = result, args


class Canvas:
    def __init__(self, display):
        self.d = X.XOpenDisplay(display.encode())
        if not self.d:
            raise RuntimeError('X に接続できません ' + display)
        self.root = X.XDefaultRootWindow(self.d)
        self.gc = X.XCreateGC(self.d, self.root, 0, None)
        X.XSetFont(self.d, self.gc, X.XLoadFont(self.d, b'fixed'))

    def rect(self, color, x, y, w, h):
        X.XSetForeground(self.d, self.gc, color)
        X.XFillRectangle(self.d, self.root, self.gc, x, y, w, h)
        X.XSync(self.d, 0)

    def text(self, w, h, seed=0, bg=0xffffff, fg=0x202020):
        """画面全体を細かい文字で埋める（端末やエディターに近い絵）。"""
        X.XSetForeground(self.d, self.gc, bg)
        X.XFillRectangle(self.d, self.root, self.gc, 0, 0, w, h)
        for row in range(h // 14 + 1):
            X.XSetForeground(self.d, self.gc, [fg, 0x0040c0, 0xb00020, fg][(row + seed) % 4])
            line = ''.join(chr(33 + (row * 31 + col * 17 + seed * 7 + col * row) % 90) for col in range(w // 6 + 1)).encode()
            X.XDrawString(self.d, self.root, self.gc, 0, row * 14 + 11, line, len(line))
        X.XSync(self.d, 0)

    def desk(self, w, h, seed=0):
        """ウィンドウ 3 枚に長さの違う行が並ぶ、普段の画面に近い絵。"""
        X.XSetForeground(self.d, self.gc, 0x2c3e50)
        X.XFillRectangle(self.d, self.root, self.gc, 0, 0, w, h)
        for n, (fx, fy, fw, fh, bg, fg) in enumerate([(.02, .03, .55, .9, 0x1e1e1e, 0xd4d4d4), (.45, .1, .52, .6, 0xffffff, 0x222222), (.3, .5, .4, .45, 0xf4f4f0, 0x304060)]):
            x, y, ww, hh = int(w * fx), int(h * fy), int(w * fw), int(h * fh)
            X.XSetForeground(self.d, self.gc, bg)
            X.XFillRectangle(self.d, self.root, self.gc, x, y, ww, hh)
            for row in range(hh // 16 - 1):
                length = (row * 37 + seed * 53 + n * 11) % (ww // 6 - 4) * (row * 7 + seed) % (ww // 9)
                X.XSetForeground(self.d, self.gc, [fg, fg, 0x4080d0][(row + seed) % 3])
                line = ''.join(' ' if (col * 13 + row) % 6 == 0 else chr(97 + (row * 31 + col * 17 + seed * 7 + col * row) % 26) for col in range(length)).encode()
                X.XDrawString(self.d, self.root, self.gc, x + 8, y + 16 + row * 16, line, len(line))
        X.XSync(self.d, 0)

    def cursor(self, shape):
        X.XDefineCursor(self.d, self.root, X.XCreateFontCursor(self.d, shape))
        X.XSync(self.d, 0)

    def close(self):
        X.XCloseDisplay(self.d)
