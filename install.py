import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys


def main():
    source = Path(__file__).resolve().parent
    data = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share')
    extension = data / 'gnome-shell/extensions/corner-chat@local'
    program = data / 'corner-chat-program'
    services = data / 'dbus-1/services'
    applications = data / 'applications'
    for command in ('openssl', 'ip', 'glib-compile-schemas'):
        if not shutil.which(command):
            raise SystemExit(f'缺少依赖 {command}')
    subprocess.run([sys.executable, '-c', 'from gi.repository import Gio, GLib'], check=True)
    extension.mkdir(parents=True, exist_ok=True)
    program.mkdir(parents=True, exist_ok=True)
    services.mkdir(parents=True, exist_ok=True)
    applications.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source / 'extension', extension, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('gschemas.compiled'))
    shutil.copytree(source / 'backend', program, dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns('__pycache__', 'choose_file.py'))
    file_chooser = program / 'choose-file'
    file_chooser.write_text(f'#!{sys.executable}\n' + (source / 'backend/choose_file.py').read_text(encoding='utf-8'),
                            encoding='utf-8')
    file_chooser.chmod(0o700)
    subprocess.run(['glib-compile-schemas', '--strict', extension / 'schemas'], check=True)
    command = shlex.join((sys.executable, str(program / 'service.py')))
    (services / 'io.github.CornerChat.service').write_text(
        f'[D-BUS Service]\nName=io.github.CornerChat\nExec={command}\n', encoding='utf-8')
    (applications / 'io.github.CornerChat.desktop').write_text(
        '[Desktop Entry]\nType=Application\nName=角聊\n'
        f'Exec="{sys.executable}" "{program / "launcher.py"}"\n'
        'Icon=mail-message-new-symbolic\nOnlyShowIn=GNOME;\nCategories=Network;Chat;\n',
        encoding='utf-8')
    print('安装完成。使用 gnome-extensions enable corner-chat@local 启用角聊。')


if __name__ == '__main__':
    main()
