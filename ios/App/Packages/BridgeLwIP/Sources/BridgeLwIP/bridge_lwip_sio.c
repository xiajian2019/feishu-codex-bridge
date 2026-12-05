#include "lwip/sio.h"

#include <errno.h>
#include <stddef.h>

/* BridgeLwIP uses an IP packet interface and does not supply a serial port.
 * Keep lwIP's optional SLIP driver linkable in non-optimised builds, but fail
 * serial opens explicitly. A platform with a real sio port may override these
 * weak definitions without changing the IP packet interface. */
#define BRIDGE_SIO_FALLBACK __attribute__((weak))

BRIDGE_SIO_FALLBACK sio_fd_t sio_open(u8_t device) {
  (void)device;
  errno = ENOTSUP;
  return NULL;
}

BRIDGE_SIO_FALLBACK void sio_send(u8_t byte, sio_fd_t descriptor) {
  (void)byte;
  (void)descriptor;
  errno = ENOTSUP;
}

BRIDGE_SIO_FALLBACK u8_t sio_recv(sio_fd_t descriptor) {
  (void)descriptor;
  errno = ENOTSUP;
  return 0;
}

BRIDGE_SIO_FALLBACK u32_t sio_read(sio_fd_t descriptor, u8_t *data, u32_t length) {
  (void)descriptor;
  (void)data;
  (void)length;
  errno = ENOTSUP;
  return 0;
}

BRIDGE_SIO_FALLBACK u32_t sio_tryread(sio_fd_t descriptor, u8_t *data, u32_t length) {
  (void)descriptor;
  (void)data;
  (void)length;
  errno = ENOTSUP;
  return 0;
}

BRIDGE_SIO_FALLBACK u32_t sio_write(sio_fd_t descriptor, const u8_t *data, u32_t length) {
  (void)descriptor;
  (void)data;
  (void)length;
  errno = ENOTSUP;
  return 0;
}

BRIDGE_SIO_FALLBACK void sio_read_abort(sio_fd_t descriptor) {
  (void)descriptor;
  errno = ENOTSUP;
}
