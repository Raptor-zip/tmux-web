# Isolated scene for benchmark-desktop.mjs. Never run on a real desktop.
# 引数: move（既定。全体が動き続ける）| quiet（キーを押したときだけ変わる）、更新間隔 ms（既定 33）
import sys
import tkinter as tk
QUIET = 'quiet' in sys.argv[1:]
STEP = next((int(a) for a in sys.argv[1:] if a.isdigit()), 33)
root = tk.Tk()
W, H = root.winfo_screenwidth(), root.winfo_screenheight()
root.geometry(f'{W}x{H}+0+0')
root.overrideredirect(True)
c = tk.Canvas(root, width=W, height=H, highlightthickness=0, bg='#202020')
c.pack()
rects = [c.create_rectangle(0, 0, 1, 1, fill='#%06x' % ((i * 193477 + 9823) % 0xffffff), outline='') for i in range(180)]
# 上端の帯は読み取り用。左端はキーで青⇔赤、続く 8 個は描画回数の 2 進数（届いた枚数を数える）
bar = c.create_rectangle(0, 0, 100, 100, fill='#0000ff', outline='')
bits = [c.create_rectangle(100 + i * 100, 0, 200 + i * 100, 100, fill='#000000', outline='') for i in range(8)]
frame = 0
red = False


def key(_event):
    global red
    red = not red
    c.itemconfig(bar, fill='#ff0000' if red else '#0000ff')


def draw():
    for i, r in enumerate(rects):
        x = (i * 137 + frame * 13) % W
        y = 110 + (i * 83 + frame * 7) % (H - 110)
        c.coords(r, x, y, x + 150, y + 80)
    for i, b in enumerate(bits):
        c.itemconfig(b, fill='#ffffff' if frame >> i & 1 else '#000000')


def tick():
    global frame
    root.after(STEP, tick)
    frame += 1
    draw()


root.bind('<KeyPress>', key)
root.focus_force()
draw()
if not QUIET:
    tick()
root.mainloop()
