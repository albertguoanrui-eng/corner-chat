from concurrent.futures import ThreadPoolExecutor
import getpass
import json
import os
from pathlib import Path
import signal
import socketserver
from threading import Thread

from gi.repository import Gio, GLib, GLibUnix

from chat import Chat, ChatError, DiscoveryRequest, PORT, discover_devices, local_addresses


NAME = 'io.github.CornerChat'
PATH = '/io/github/CornerChat'
INTERFACE = Gio.DBusNodeInfo.new_for_xml(f'''
    <node><interface name="{NAME}">
        <method name="Request">
            <arg name="action" type="s" direction="in"/>
            <arg name="payload" type="s" direction="in"/>
            <arg name="response" type="s" direction="out"/>
        </method>
    </interface></node>
''').interfaces[0]


def main():
    storage = Path(os.environ.get('XDG_DATA_HOME') or Path.home() / '.local/share') / 'corner-chat'
    directory = Path(os.environ.get('CORNER_CHAT_DATA') or storage)
    bind = os.environ.get('CORNER_CHAT_BIND', '0.0.0.0')
    port = int(os.environ.get('CORNER_CHAT_PORT', PORT))
    chat = Chat(directory, getpass.getuser()[:24], bind, port)
    chat.start()
    try:
        discovery = socketserver.UDPServer((bind, port), DiscoveryRequest)
    except OSError:
        discovery = None
        print('局域网发现端口不可用。', flush=True)
    if discovery:
        Thread(target=discovery.serve_forever, daemon=True).start()
    pool = ThreadPoolExecutor(max_workers=4)
    downloads = ThreadPoolExecutor(max_workers=2)
    loop = GLib.MainLoop()
    quit_invocation = None

    def request(action, args):
        if action == 'snapshot':
            return chat.snapshot(args['peer'], args['read'])
        if action == 'profile':
            return {'addresses': local_addresses(), 'port': port}
        if action == 'discover':
            return {'addresses': discover_devices(port), 'port': port}
        if action == 'search':
            return chat.search(args['peer'], args['keyword'])
        if action == 'rename':
            nick = args['nick'].strip()
            if not 1 <= len(nick) <= 24:
                raise ChatError('昵称需要 1 到 24 个字符。')
            with chat.lock, chat.db:
                chat.db.execute('UPDATE profile SET nick=? WHERE id=1', (nick,))
            return nick
        if action == 'pair':
            return chat.request_pair(args['address'])
        if action in ('accept', 'decline'):
            return chat.accept(args['peer'], action == 'accept')
        if action == 'send':
            return chat.send(args['peer'], args.get('body', ''), args.get('retry', ''))
        if action == 'offer_file':
            return chat.offer_file(args['peer'], args.get('path', ''), args.get('retry', ''))
        if action == 'receive_file':
            transfer = chat.begin_receive(args['peer'], args['id'], args['path'])
            downloads.submit(chat.receive_file, *transfer)
            return True
        if action == 'decline_file':
            return chat.decline_file(args['peer'], args['id'])
        raise ChatError('未知操作。')

    def reply(invocation, action, payload):
        try:
            response = {'data': request(action, json.loads(payload))}
        except ChatError as error:
            response = {'error': str(error)}
        except (ValueError, TypeError, KeyError, AttributeError, OSError) as error:
            response = {'error': '无法处理请求。'}
            print(f'{action}: {type(error).__name__}', flush=True)
        except Exception as error:
            response = {'error': '本地聊天服务处理失败。'}
            print(f'{action}: {type(error).__name__}', flush=True)
        invocation.return_value(GLib.Variant('(s)', (json.dumps(response, ensure_ascii=False),)))

    def on_request(_connection, _sender, _path, _interface, _method, parameters, invocation):
        nonlocal quit_invocation
        action, payload = parameters.unpack()
        if action == 'quit':
            if chat.receiving_files():
                invocation.return_value(GLib.Variant('(s)', ('{"error":"文件正在接收，请完成后再退出。"}',)))
                return
            quit_invocation = invocation
            loop.quit()
            return
        pool.submit(reply, invocation, action, payload)

    conn = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    conn.set_exit_on_close(True)
    conn.register_object(PATH, INTERFACE, on_request, None, None)
    name_id = Gio.bus_own_name_on_connection(conn, NAME, Gio.BusNameOwnerFlags.NONE,
                                            None, lambda *_: loop.quit())
    GLibUnix.signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, loop.quit)
    loop.run()
    if discovery:
        discovery.shutdown()
        discovery.server_close()
    chat.server.shutdown()
    chat.server.server_close()
    pool.shutdown()
    downloads.shutdown()
    if quit_invocation:
        quit_invocation.return_value(GLib.Variant('(s)', ('{"data":true}',)))
        conn.flush_sync(None)
    Gio.bus_unown_name(name_id)


if __name__ == '__main__':
    main()
