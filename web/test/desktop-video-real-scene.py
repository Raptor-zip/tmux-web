# desktop-video-real.cjs の仮想画面。四隅と中央に目印を描き、クリックの位置とキーを stdout に知らせる
import tkinter as tk
root = tk.Tk()
W, H = root.winfo_screenwidth(), root.winfo_screenheight()
root.geometry(f'{W}x{H}+0+0')
root.overrideredirect(True)
c = tk.Canvas(root, width=W, height=H, highlightthickness=0, bg='#203040', cursor='crosshair')
c.pack()
for i in range(0, W, 120):
    c.create_line(i, 0, i, H, fill='#405870')
for i in range(0, H, 120):
    c.create_line(0, i, W, i, fill='#405870')
for i in range(30):
    c.create_text(W // 3, 60 + i * 30, text=f'line {i:02d}  The quick brown fox jumps over the lazy dog 0123456789', fill='#d0d8e0', font=('monospace', 11), anchor='w')
for x, y, color in [(0, 0, '#ff0000'), (W - 40, 0, '#00ff00'), (0, H - 40, '#0000ff'), (W - 40, H - 40, '#ffff00'), (W // 2 - 20, H // 2 - 20, '#ff00ff')]:
    c.create_rectangle(x, y, x + 40, y + 40, fill=color, outline='')
hand = tk.Frame(root, width=200, height=200, bg='#808080', cursor='hand2')
hand.place(x=200, y=700)


def click(event):
    x, y = event.x_root, event.y_root
    print('click', x, y, flush=True)
    c.create_rectangle(x - 10, y - 10, x + 10, y + 10, fill='#ffffff', outline='')


root.bind_all('<ButtonPress-1>', click)
root.bind_all('<KeyPress>', lambda event: print('key', event.keysym, flush=True))
root.focus_force()
root.mainloop()
