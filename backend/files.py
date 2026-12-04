import hashlib
import os
from pathlib import Path
import stat
from tempfile import NamedTemporaryFile


MAX_FILE_SIZE = 32 * 1024 * 1024
CHUNK_SIZE = 64 * 1024


class FileError(Exception):
    pass


def valid_name(value):
    return (isinstance(value, str) and value not in ('.', '..') and 0 < len(value.encode()) <= 255
            and value.isprintable() and '/' not in value and '\\' not in value)


def stage_file(source, spool):
    name = source.name
    if not valid_name(name):
        raise FileError('这个文件名不受支持。')
    descriptor = os.open(source, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as incoming:
        info = os.fstat(incoming.fileno())
        if not stat.S_ISREG(info.st_mode):
            raise FileError('请选择一个普通文件。')
        if info.st_size > MAX_FILE_SIZE:
            raise FileError('单个文件最大为 32 MiB。')
        digest = hashlib.sha256()
        size = 0
        with spool.open('xb') as output:
            for chunk in iter(lambda: incoming.read(CHUNK_SIZE), b''):
                size += len(chunk)
                if size > MAX_FILE_SIZE:
                    raise FileError('单个文件最大为 32 MiB。')
                digest.update(chunk)
                output.write(chunk)
    return name, size, digest.hexdigest()


def save_file(stream, destination, size, expected_digest):
    digest = hashlib.sha256()
    temporary = None
    try:
        with NamedTemporaryFile(prefix='.corner-chat-', dir=destination.parent, delete=False) as output:
            temporary = Path(output.name)
            remaining = size
            while remaining:
                chunk = stream.read(min(CHUNK_SIZE, remaining))
                if not chunk:
                    raise FileError('传输中断，请重新接收。')
                remaining -= len(chunk)
                digest.update(chunk)
                output.write(chunk)
        if digest.hexdigest() != expected_digest:
            raise FileError('文件校验失败，请重新接收。')
        # Install the complete file without replacing an existing destination.
        os.link(temporary, destination)
    except FileExistsError as error:
        raise FileError('这个位置已有同名文件。请另存。') from error
    except OSError as error:
        raise FileError('无法完整接收或保存文件，请重试。') from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
