// peercred(fd) -> { pid, uid, gid }: the kernel's credentials of the peer of a connected unix socket (SO_PEERCRED).
// Service-user mode (S5c, design §R3c-3): the server accepts a runner only on the uid the kernel gives here. The fd is
// read, never duplicated, closed or changed. Any failure throws; the caller refuses the peer.
#define _GNU_SOURCE
#include <errno.h>
#include <string.h>
#include <sys/socket.h>
#include <node_api.h>

static napi_value throw_error(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

static napi_value set_int(napi_env env, napi_value target, const char *name, int64_t value) {
  napi_value number;
  if (napi_create_int64(env, value, &number) != napi_ok) return NULL;
  if (napi_set_named_property(env, target, name, number) != napi_ok) return NULL;
  return target;
}

static napi_value peercred(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 1) {
    return throw_error(env, "peercred: one argument, the fd");
  }
  napi_valuetype type;
  if (napi_typeof(env, argv[0], &type) != napi_ok || type != napi_number) {
    return throw_error(env, "peercred: the fd is not a number");
  }
  int32_t fd;
  if (napi_get_value_int32(env, argv[0], &fd) != napi_ok || fd < 0) {
    return throw_error(env, "peercred: the fd is not a descriptor");
  }
  struct ucred cred;
  socklen_t len = sizeof(cred);
  memset(&cred, 0, sizeof(cred));
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) != 0) {
    return throw_error(env, strerror(errno));
  }
  if (len != sizeof(cred)) return throw_error(env, "peercred: short answer");
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok) return NULL;
  if (!set_int(env, result, "pid", cred.pid) || !set_int(env, result, "uid", cred.uid) ||
      !set_int(env, result, "gid", cred.gid)) {
    return NULL;
  }
  return result;
}

static napi_value init(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "peercred", NAPI_AUTO_LENGTH, peercred, NULL, &fn) != napi_ok) return NULL;
  if (napi_set_named_property(env, exports, "peercred", fn) != napi_ok) return NULL;
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
