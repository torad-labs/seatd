#define _GNU_SOURCE
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <stdio.h>
#include <unistd.h>

/*
 * A program of many threads that share one descriptor table, but for the last, which parts from it (unshare(2)) and
 * then opens the file it is given: that file is in that thread's table and in no other. It runs until its input ends.
 */
#define SHARING_THREADS 24

static void *share(void *unused) {
  (void)unused;
  pause();
  return NULL;
}

static void *part(void *path) {
  if (unshare(CLONE_FILES) < 0 || open(path, O_WRONLY | O_CREAT, 0600) < 0) {
    perror("a table of its own");
    _exit(1);
  }
  if (write(STDOUT_FILENO, "ready\n", 6) != 6) _exit(1);
  pause();
  return NULL;
}

int main(int count, char **words) {
  pthread_t thread;
  if (count != 2) return 2;
  for (int index = 0; index < SHARING_THREADS; index++) {
    if (pthread_create(&thread, NULL, share, NULL) != 0) return 1;
  }
  if (pthread_create(&thread, NULL, part, words[1]) != 0) return 1;
  char byte;
  while (read(STDIN_FILENO, &byte, 1) > 0) {
  }
  return 0;
}
