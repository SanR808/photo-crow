// Temporary, read-only OLE recipient for native-drop.ts (Windows PowerShell, STA).
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Threading.Tasks;
using System.Windows.Forms;

public sealed class PhotoCrowDropTarget : Form
{
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Point pt);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, int flag);
    [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr info);

    readonly IntPtr source;
    readonly int sourcePid;
    readonly Point start, end;
    readonly string[] expected;
    string[] hashes;
    Exception error;
    bool entered, releasing;

    static IntPtr Root(Point p) { return GetAncestor(WindowFromPoint(p), 2); }
    static bool Down(int key) { return GetAsyncKeyState(key) < 0; }

    PhotoCrowDropTarget(IntPtr hwnd, int pid, Point card, string[] paths)
    {
        source = GetAncestor(hwnd, 2);
        start = card;
        expected = paths;
        int actual;
        GetWindowThreadProcessId(source, out actual);
        if (pid != actual) throw new InvalidOperationException("Source PID mismatch");
        sourcePid = pid;
        // Put the drop surface on the same horizontal line as the card.
        end = new Point(start.X + 220, start.Y);
        StartPosition = FormStartPosition.Manual;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        TopMost = true;
        Bounds = new Rectangle(end.X - 80, end.Y - 40, 160, 80);
        BackColor = Color.MidnightBlue;
        AllowDrop = true;
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    // Keep the OLE receiver from taking focus as WinForms starts its message loop.
    // Only the verified Photo Crow window may own focus during the entire gesture.
    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            parameters.ExStyle |= 0x08000000; // WS_EX_NOACTIVATE
            return parameters;
        }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.DrawString("Photo Crow / Drop test", Font, Brushes.White, 16, 30);
    }

    protected override void OnDragEnter(DragEventArgs e) { OnDragOver(e); }
    protected override void OnDragOver(DragEventArgs e)
    {
        entered = e.Data.GetDataPresent(DataFormats.FileDrop, false) &&
            (e.AllowedEffect & DragDropEffects.Copy) != 0;
        e.Effect = entered ? DragDropEffects.Copy : DragDropEffects.None;
    }

    protected override void OnDragDrop(DragEventArgs e)
    {
        if (!releasing) return;
        try
        {
            var paths = e.Data.GetData(DataFormats.FileDrop, false) as string[];
            if (paths == null || paths.Length != expected.Length)
                throw new Exception("Wrong FileDrop count: " + (paths == null ? -1 : paths.Length) + "/" + expected.Length);
            Array.Sort(paths, StringComparer.OrdinalIgnoreCase);
            Array.Sort(expected, StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < paths.Length; ++i)
                if (!String.Equals(expected[i], paths[i], StringComparison.OrdinalIgnoreCase))
                    throw new Exception("FileDrop is not the expected original");
            using (var digest = SHA256.Create())
                hashes = Array.ConvertAll(paths, path =>
                    BitConverter.ToString(digest.ComputeHash(File.ReadAllBytes(path))).Replace("-", "").ToLowerInvariant());
            e.Effect = DragDropEffects.Copy;
        }
        catch (Exception ex) { error = ex; }
    }

    void Guard(Point cursor, bool pressed)
    {
        if (Cursor.Position != cursor) throw new InvalidOperationException("Cursor moved during test");
        if (GetForegroundWindow() != source) throw new InvalidOperationException("Test window lost focus");
        if (Root(start) != source || Root(end) != Handle)
            throw new InvalidOperationException("Test window or drop target obscured");
        if (Down(1) != pressed || Down(2) || Down(4) || Down(16) || Down(17) || Down(18))
            throw new InvalidOperationException("Unexpected mouse button or keyboard modifier");
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        Point previous = Cursor.Position, point = previous;
        bool held = false;
        try
        {
            // Wait for both applications to have visible surfaces before checking hit tests.
            await Task.Delay(120);
            // The receiver is started after Electron's focus request. Ask Windows once
            // for the verified source, before checking idle state. Never refocus mid-drag.
            int actual;
            GetWindowThreadProcessId(source, out actual);
            if (actual != sourcePid) throw new InvalidOperationException("Source has changed");
            if (GetForegroundWindow() != source) SetForegroundWindow(source);
            // Require a quiet, unobstructed desktop before moving the pointer.
            int quiet = 0;
            for (int i = 0; i < 140 && quiet < 6; i++)
            {
                await Task.Delay(100);
                Point current = Cursor.Position;
                if (current != point || GetForegroundWindow() != source ||
                    Root(start) != source || Root(end) != Handle ||
                    Down(1) || Down(2) || Down(4) || Down(16) || Down(17) || Down(18))
                    quiet = 0;
                else ++quiet;
                point = current;
            }
            if (quiet < 6)
            {
                Guard(point, false);
                throw new InvalidOperationException("Test desktop did not stay idle");
            }
            previous = point = Cursor.Position;
            Guard(previous, false);
            if (SystemInformation.MouseButtonsSwapped) throw new Exception("Nonstandard mouse layout");
            Cursor.Position = point = start;
            await Task.Delay(50);
            Guard(point, false);
            mouse_event(2, 0, 0, 0, UIntPtr.Zero); // left down, only over Photo Crow
            held = true;
            for (int i = 1; i <= 20; ++i)
            {
                await Task.Delay(i == 1 ? 100 : 25);
                Guard(point, true);
                var next = new Point(start.X + (end.X - start.X) * i / 20, start.Y);
                IntPtr under = Root(next);
                if (under != source && under != Handle) throw new Exception("Unexpected window in drag path");
                Cursor.Position = point = next;
            }
            for (int i = 0; !entered && i < 20; ++i) await Task.Delay(25);
            Guard(end, true);
            if (!entered) throw new Exception("No native FileDrop with Copy offered by Photo Crow");
            releasing = true;
            mouse_event(4, 0, 0, 0, UIntPtr.Zero);
            held = false;
            for (int i = 0; hashes == null && error == null && i < 40; ++i) await Task.Delay(25);
            if (hashes == null && error == null) throw new Exception("OLE drop did not complete");
        }
        catch (Exception ex) { error = ex; }
        finally
        {
            if (held && Down(1))
            {
                // On cancellation only release over a verified test window.
                // Our recipient ignores any data when releasing == false.
                if (Root(end) == Handle) Cursor.Position = end;
                else if (Root(start) == source) Cursor.Position = start;
                IntPtr under = Root(Cursor.Position);
                if (under == Handle || under == source) mouse_event(4, 0, 0, 0, UIntPtr.Zero);
            }
            if (!Down(1) && Cursor.Position == point) Cursor.Position = previous;
            Close();
        }
    }

    public static string[] Receive(long hwnd, int pid, int x, int y, string[] paths)
    {
        SetThreadDpiAwarenessContext(new IntPtr(-4));
        using (var target = new PhotoCrowDropTarget(new IntPtr(hwnd), pid, new Point(x, y), paths))
        {
            Application.Run(target);
            if (target.error != null) throw target.error;
            return target.hashes;
        }
    }
}
