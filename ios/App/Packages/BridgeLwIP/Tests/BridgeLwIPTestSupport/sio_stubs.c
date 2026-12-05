#include "BridgeLwIPTestSupport.h"

#include <errno.h>
#include <stddef.h>
#include <stdint.h>

/* The BridgeLwIP target supplies the fallback; do not mask it with test-only
 * definitions so this check exercises the same link path as the app. */
struct sio_status_s;
extern struct sio_status_s *sio_open(uint8_t device);

int bridge_lwip_test_serial_open_is_unsupported(void) {
  errno = 0;
  struct sio_status_s *descriptor = sio_open(0);
  return descriptor == NULL && errno == ENOTSUP;
}
