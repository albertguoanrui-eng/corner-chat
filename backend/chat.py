import hashlib
import hmac
from ipaddress import IPv4Address, IPv4Network
import json
import re
import secrets
import socket
import socketserver
import sqlite3
import ssl
import subprocess
from threading import Lock, Thread
import time
from uuid import uuid4


PORT = 42177
MAX_PACKET = 65536
TIMEOUT = 4
DISCOVERY_REQUEST = b'CornerChat/1?'
DISCOVERY_REPLY = b'CornerChat/1!'
DISCOVERY_NONCE_SIZE = 16
LAN = tuple(map(IPv4Network, (
    '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16',
    '100.64.0.0/10', '127.0.0.0/8',
)))


class ChatError(Exception):
    pass


def allowed_ip(value):
    return any(IPv4Address(value) in network for network in LAN)


def endpoint(value):
    host, colon, port = value.strip().partition(':')
    try:
        if not allowed_ip(host) or (colon and not port.isascii()):
            raise ValueError
        port = int(port) if colon else PORT
        if not 1 <= port <= 65535:
            raise ValueError
    except ValueError as error:
        raise ChatError('请输入内网 IPv4 地址，例如 192.168.1.23。') from error
    return host, port


def receive(sock):
    with sock.makefile('rb') as stream:
        line = stream.readline(MAX_PACKET + 1)
    if len(line) > MAX_PACKET or not line.endswith(b'\n'):
        raise ChatError('消息格式无效。')
    packet = json.loads(line)
    if not isinstance(packet, dict):
        raise ChatError('消息格式无效。')
    return packet


def transmit(sock, packet):
    sock.sendall(json.dumps(packet, ensure_ascii=False).encode() + b'\n')


def pairing_code(sender, receiver, token):
    digest = hashlib.sha256((sender + receiver + token).encode()).hexdigest()[:12].upper()
    return f'{digest[:4]}-{digest[4:8]}-{digest[8:]}'


def local_interfaces():
    result = subprocess.run(['ip', '-j', '-4', 'address', 'show'], capture_output=True,
                            check=True, timeout=2)
    return [address for interface in json.loads(result.stdout) if interface['ifname'] != 'lo'
            for address in interface.get('addr_info', []) if allowed_ip(address['local'])]


def local_addresses():
    return list(dict.fromkeys(address['local'] for address in local_interfaces()))


def discover_devices(port):
    interfaces = local_interfaces()
    own_addresses = {address['local'] for address in interfaces}
    targets = {address['broadcast'] for address in interfaces
               if 'broadcast' in address and allowed_ip(address['broadcast'])}
    if not targets:
        return []
    nonce = secrets.token_bytes(DISCOVERY_NONCE_SIZE)
    expected = DISCOVERY_REPLY + nonce
    devices = set()
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for host in targets:
            try:
                sock.sendto(DISCOVERY_REQUEST + nonce, (host, port))
            except OSError:
                continue  # A network interface can go down during discovery.
        end = time.monotonic() + 1.2
        while len(devices) < 32:
            remaining = end - time.monotonic()
            if remaining <= 0:
                break
            sock.settimeout(remaining)
            try:
                reply, (host, reply_port) = sock.recvfrom(len(expected) + 1)
            except TimeoutError:
                break
            if reply == expected and reply_port == port and host not in own_addresses and allowed_ip(host):
                devices.add(host)
    return sorted(devices, key=IPv4Address)


class DiscoveryRequest(socketserver.BaseRequestHandler):
    def handle(self):
        packet, sock = self.request
        if (len(packet) == len(DISCOVERY_REQUEST) + DISCOVERY_NONCE_SIZE and
                packet.startswith(DISCOVERY_REQUEST) and allowed_ip(self.client_address[0])):
            sock.sendto(DISCOVERY_REPLY + packet[len(DISCOVERY_REQUEST):], self.client_address)


class LanServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True

    def verify_request(self, request, address):
        return allowed_ip(address[0])


class LanRequest(socketserver.BaseRequestHandler):
    def handle(self):
        chat = self.server.chat
        self.request.settimeout(TIMEOUT)
        try:
            with chat.tls_server.wrap_socket(self.request, server_side=True) as sock:
                try:
                    data = chat.handle(self.client_address[0], receive(sock))
                except (ChatError, ValueError, TypeError) as error:
                    message = str(error) if isinstance(error, ChatError) else '消息格式无效。'
                    transmit(sock, {'error': message})
                else:
                    transmit(sock, {'data': data})
        except OSError:
            return


class Chat:
    def __init__(self, directory, nick, bind, port):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.bind = bind
        self.port = port
        self.lock = Lock()
        self.db = sqlite3.connect(directory / 'chat.sqlite3', check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS profile (id INTEGER PRIMARY KEY, nick TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS peers (
                id TEXT PRIMARY KEY, ip TEXT NOT NULL, port INTEGER NOT NULL,
                nick TEXT NOT NULL, token TEXT NOT NULL, status TEXT NOT NULL,
                updated INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, peer TEXT NOT NULL,
                body TEXT NOT NULL, status TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS messages_peer ON messages (peer, seq);
        ''')
        with self.db:
            self.db.execute('INSERT OR IGNORE INTO profile VALUES (1, ?)', (nick,))
            self.db.execute("UPDATE messages SET status='failed' WHERE status='sending'")

        cert, key = directory / 'cert.pem', directory / 'key.pem'
        if not cert.exists() or not key.exists():
            subprocess.run([
                'openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
                '-noenc', '-days', '3650', '-subj', '/CN=CornerChat', '-keyout', key, '-out', cert,
            ], capture_output=True, check=True, timeout=10)
        self.id = hashlib.sha256(ssl.PEM_cert_to_DER_cert(cert.read_text())).hexdigest()
        self.tls_server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls_server.load_cert_chain(cert, key)
        self.tls_client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        self.tls_client.check_hostname = False
        self.tls_client.verify_mode = ssl.CERT_NONE  # Local certificates are pinned after pairing.
        self.tls_server.minimum_version = self.tls_client.minimum_version = ssl.TLSVersion.TLSv1_2

    def start(self):
        self.server = LanServer((self.bind, self.port), LanRequest)
        self.server.chat = self
        Thread(target=self.server.serve_forever, daemon=True).start()

    def ask(self, host, port, expected, build):
        try:
            with socket.create_connection((host, port), timeout=TIMEOUT) as connection:
                with self.tls_client.wrap_socket(connection) as sock:
                    peer_id = hashlib.sha256(sock.getpeercert(binary_form=True)).hexdigest()
                    if peer_id == self.id:
                        raise ChatError('这是本机地址，请输入对方的地址。')
                    if expected and not hmac.compare_digest(peer_id, expected):
                        raise ChatError('对方的设备身份已变化，请确认地址。')
                    transmit(sock, build(peer_id))
                    result = receive(sock)
        except (OSError, ValueError) as error:
            raise ChatError('无法连接对方，请检查地址和在线状态。') from error
        if 'error' in result:
            raise ChatError(result['error'])
        if 'data' not in result:
            raise ChatError('对方返回了无效的响应。')
        return result['data']

    def nick(self):
        return self.db.execute('SELECT nick FROM profile WHERE id=1').fetchone()['nick']

    def peer(self, peer_id):
        row = self.db.execute('SELECT * FROM peers WHERE id=?', (peer_id,)).fetchone()
        if row is None:
            raise ChatError('联系人不存在。')
        return row

    def snapshot(self, peer_id, read):
        with self.lock, self.db:
            if read:
                self.db.execute("UPDATE messages SET status='received' WHERE peer=? AND status='unread'",
                                (peer_id,))
            peers = []
            for peer in self.db.execute('''
                SELECT peers.*, (SELECT count(*) FROM messages
                    WHERE peer=peers.id AND status='unread') AS unread
                FROM peers ORDER BY updated DESC
            '''):
                item = {key: peer[key] for key in ('id', 'ip', 'port', 'nick', 'status', 'unread')}
                if peer['status'] == 'outgoing':
                    item['code'] = pairing_code(self.id, peer['id'], peer['token'])
                elif peer['status'] == 'incoming':
                    item['code'] = pairing_code(peer['id'], self.id, peer['token'])
                peers.append(item)
            messages = self.db.execute('''
                SELECT id, body, status FROM messages WHERE peer=? ORDER BY seq DESC LIMIT 100
            ''', (peer_id,)).fetchall()
            return {'nick': self.nick(), 'peers': peers,
                    'messages': [dict(message) for message in reversed(messages)]}

    def search(self, peer_id, keyword):
        keyword = keyword.strip()
        if not keyword:
            return {'messages': [], 'more': False}
        with self.lock:
            messages = self.db.execute('''
                SELECT id, body, status FROM messages WHERE peer=? AND instr(lower(body), lower(?)) > 0
                ORDER BY seq DESC LIMIT 51
            ''', (peer_id, keyword)).fetchall()
        return {'messages': [dict(message) for message in messages[:50]], 'more': len(messages) > 50}

    def request_pair(self, address):
        host, port = endpoint(address)
        peer_id = ''

        def build(identity):
            nonlocal peer_id
            peer_id = identity
            with self.lock, self.db:
                row = self.db.execute('SELECT * FROM peers WHERE id=?', (peer_id,)).fetchone()
                if row and row['status'] == 'incoming':
                    raise ChatError('对方已发来邀请，请在会话列表中查看。')
                token = row['token'] if row else secrets.token_hex(32)
                if row is None:
                    self.db.execute('INSERT INTO peers VALUES (?, ?, ?, ?, ?, ?, ?)',
                                    (peer_id, host, port, host, token, 'outgoing', time.time_ns()))
                else:
                    self.db.execute('UPDATE peers SET ip=?, port=? WHERE id=?', (host, port, peer_id))
                return {'kind': 'pair', 'from': self.id, 'token': token,
                        'port': self.port, 'nick': self.nick()}

        nick = self.ask(host, port, None, build)
        if not isinstance(nick, str) or not 1 <= len(nick) <= 24:
            raise ChatError('对方返回了无效的昵称。')
        with self.lock, self.db:
            self.db.execute('UPDATE peers SET nick=? WHERE id=?', (nick, peer_id))
        return peer_id

    def accept(self, peer_id, accepted):
        with self.lock:
            peer = self.peer(peer_id)
            if peer['status'] != 'incoming':
                raise ChatError('这条邀请已处理。')
            nick = self.nick()
        self.ask(peer['ip'], peer['port'], peer_id, lambda _: {
            'kind': 'accept' if accepted else 'decline', 'from': self.id, 'token': peer['token'], 'nick': nick,
        })
        with self.lock, self.db:
            if accepted:
                self.db.execute("UPDATE peers SET status='paired' WHERE id=?", (peer_id,))
            else:
                self.db.execute('DELETE FROM peers WHERE id=?', (peer_id,))

    def send(self, peer_id, body, retry_id):
        with self.lock, self.db:
            peer = self.peer(peer_id)
            if peer['status'] != 'paired':
                raise ChatError('配对完成后才能发送消息。')
            if retry_id:
                row = self.db.execute("SELECT body FROM messages WHERE id=? AND peer=? AND status='failed'",
                                      (retry_id, peer_id)).fetchone()
                if row is None:
                    raise ChatError('这条消息已处理。')
                body = row['body']
                message_id = retry_id
                self.db.execute("UPDATE messages SET status='sending' WHERE id=?", (message_id,))
            else:
                if not body.strip() or len(body) > 2000:
                    raise ChatError('请输入 1 到 2,000 字的消息。')
                message_id = uuid4().hex
                self.db.execute('INSERT INTO messages (id, peer, body, status) VALUES (?, ?, ?, ?)',
                                (message_id, peer_id, body, 'sending'))
            self.db.execute('UPDATE peers SET updated=? WHERE id=?', (time.time_ns(), peer_id))
        status = 'failed'
        try:
            self.ask(peer['ip'], peer['port'], peer_id, lambda _: {
                'kind': 'message', 'from': self.id, 'token': peer['token'],
                'id': message_id, 'body': body,
            })
            status = 'sent'
        except ChatError:
            pass  # The persisted message exposes a retry action in the conversation.
        finally:
            with self.lock, self.db:
                self.db.execute('UPDATE messages SET status=? WHERE id=?', (status, message_id))
        return status

    def handle(self, host, packet):
        kind, peer_id, token = (packet.get(key) for key in ('kind', 'from', 'token'))
        if not all(isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value)
                   for value in (peer_id, token)) or peer_id == self.id:
            raise ChatError('设备身份无效。')
        nick = packet.get('nick')
        if kind in ('pair', 'accept') and (not isinstance(nick, str) or not 1 <= len(nick) <= 24):
            raise ChatError('对方的昵称无效。')
        with self.lock, self.db:
            peer = self.db.execute('SELECT * FROM peers WHERE id=?', (peer_id,)).fetchone()
            if kind == 'decline' and peer is None:
                return True
            if peer and not hmac.compare_digest(token, peer['token']):
                raise ChatError('配对信息不匹配。')
            if kind == 'pair':
                port = packet.get('port')
                if type(port) is not int or not 1 <= port <= 65535:
                    raise ChatError('配对信息无效。')
                self.db.execute('''
                    INSERT INTO peers VALUES (?, ?, ?, ?, ?, 'incoming', ?)
                    ON CONFLICT(id) DO UPDATE SET ip=excluded.ip, port=excluded.port, nick=excluded.nick
                ''', (peer_id, host, port, nick, token, time.time_ns()))
                return self.nick()
            if peer is None:
                raise ChatError('请先配对。')
            if kind == 'accept' and peer['status'] in ('outgoing', 'paired'):
                self.db.execute("UPDATE peers SET status='paired', nick=? WHERE id=?", (nick, peer_id))
            elif kind == 'decline' and peer['status'] == 'outgoing':
                self.db.execute('DELETE FROM peers WHERE id=?', (peer_id,))
            elif kind == 'message' and peer['status'] == 'paired':
                message_id, body = packet.get('id'), packet.get('body')
                if not isinstance(message_id, str) or not re.fullmatch('[0-9a-f]{32}', message_id) or \
                        not isinstance(body, str) or not body.strip() or len(body) > 2000:
                    raise ChatError('文字消息无效。')
                self.db.execute("INSERT OR IGNORE INTO messages (id, peer, body, status) VALUES (?, ?, ?, 'unread')",
                                (message_id, peer_id, body))
                self.db.execute('UPDATE peers SET updated=? WHERE id=?', (time.time_ns(), peer_id))
            else:
                raise ChatError('请先完成配对。')
        return True
