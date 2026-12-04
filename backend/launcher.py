import subprocess
import time

from gi.repository import Gio, GLib


def main():
    subprocess.run(['gnome-extensions', 'enable', 'corner-chat@local'], check=True)
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    for _ in range(30):
        try:
            reply = bus.call_sync('org.gnome.Shell', '/io/github/CornerChat/Window',
                                  'io.github.CornerChat.Window', 'Show', None, None,
                                  Gio.DBusCallFlags.NO_AUTO_START, 800, None)
            if reply.unpack()[0]:
                return
        except GLib.Error as error:
            if not any(error.matches(Gio.dbus_error_quark(), code)
                       for code in (Gio.DBusError.UNKNOWN_METHOD, Gio.DBusError.UNKNOWN_OBJECT)):
                raise
        time.sleep(0.1)
    raise SystemExit('GNOME 暂未加载角聊窗口。')


if __name__ == '__main__':
    main()
