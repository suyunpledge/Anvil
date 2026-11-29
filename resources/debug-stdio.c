/* Linked only into the temporary debug build. Connect before user constructors. */
#include <stdio.h>
#include <stdlib.h>
#ifdef _WIN32
#include <windows.h>
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <string.h>
#endif

__attribute__((constructor(101))) static void anvil_connect_stdio(void) {
    const char *name = getenv("ANVIL_DEBUG_STDIO");
    if (!name) _Exit(125);
#ifdef _WIN32
    int fd = _open(name, _O_RDWR | _O_BINARY | _O_NOINHERIT);
    if (fd < 0) _Exit(125);
    DWORD handles[] = {STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE};
    for (int i = 0; i < 3; i++) {
        if (_dup2(fd, i) != 0 || !SetStdHandle(handles[i], (HANDLE)_get_osfhandle(i))) _Exit(125);
        _setmode(i, _O_TEXT);
    }
    if (fd > 2) _close(fd);
#else
    struct sockaddr_un addr = {0};
    addr.sun_family = AF_UNIX;
    if (strlen(name) >= sizeof(addr.sun_path)) _Exit(125);
    strcpy(addr.sun_path, name);
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0 || connect(fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) _Exit(125);
    for (int i = 0; i < 3; i++) if (dup2(fd, i) < 0) _Exit(125);
    if (fd > 2) close(fd);
#endif
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
}
