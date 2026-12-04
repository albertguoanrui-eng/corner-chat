import json
import sys

import gi

gi.require_version('Gtk', '4.0')
from gi.repository import Gio, GLib, Gtk


def main():
    operation = sys.argv[1]
    saving = operation == 'save'
    Gtk.init()
    loop = GLib.MainLoop()
    answer = {'path': None}
    dialog = Gtk.FileDialog(title='选择保存位置' if saving else '选择要发送的文件')
    downloads = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD)
    if downloads:
        folder = Gio.File.new_for_path(downloads)
        if folder.query_exists(None):
            dialog.set_initial_folder(folder)

    def finish(chooser, result):
        try:
            selected = chooser.save_finish(result) if saving else chooser.open_finish(result)
            answer['path'] = selected.get_path()
            if answer['path'] is None:
                answer['error'] = '请选择本机文件路径。'
        except GLib.Error as error:
            if not any(error.matches(Gtk.dialog_error_quark(), code)
                       for code in (Gtk.DialogError.CANCELLED, Gtk.DialogError.DISMISSED)):
                answer['error'] = '无法选择文件。'
        finally:
            loop.quit()

    if saving:
        dialog.set_initial_name(sys.argv[2])
        dialog.save(None, None, finish)
    else:
        dialog.open(None, None, finish)
    loop.run()
    print(json.dumps(answer, ensure_ascii=False))


if __name__ == '__main__':
    main()
