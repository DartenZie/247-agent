/**
 * How every configuration file is read: `agent.yaml`, a tasks file, a manifest. Only a
 * regular file is read. A FIFO, a socket or a device named as configuration would block the
 * reader or feed it a stream, so it is opened without blocking, checked, and refused unread.
 */
import { closeSync, fstatSync, openSync, readFileSync, constants as fsConstants } from 'node:fs';

/** Thrown for a path that is not a regular file; its message names what it is. */
export class NotRegularFileError extends Error {}

/** The UTF-8 text of a regular file; throws for anything else, and as `readFileSync` does. */
export function readConfigText(path: string): string {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      const what = st.isDirectory()
        ? 'a directory'
        : st.isFIFO()
          ? 'a FIFO'
          : st.isSocket()
            ? 'a socket'
            : 'a device';
      throw new NotRegularFileError(`not a regular file (${what}): not read`);
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
