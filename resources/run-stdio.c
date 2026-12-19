/* The IDE uses pipes, so prompts must reach the console before scanf waits. */
#include <stdio.h>

__attribute__((constructor)) static void anvil_stdio_init(void) {
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
}
