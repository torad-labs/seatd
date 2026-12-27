#define _POSIX_C_SOURCE 200809L
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* One thread, with a real descriptor table and real child processes for the host to observe. */
static void failed(const char *operation) {
  perror(operation);
  _exit(1);
}

static void make_pipe(int ends[2]) {
  if (pipe(ends) < 0) failed("pipe");
}

/*
 * A child spec begins with its word count, then a count of environment overrides and the KEY=value words.
 * Exec installs those values in the kernel's initial environment, which is what Linux's /proc reads.
 * Cat stands for an OS tool whose environment macOS hides; it echoes a byte before we expose the tree.
 * For every other child, fd 0 is still the test runner's lifetime pipe.
 */
static int start_child(char *binary, char ***next) {
  char **cursor = *next;
  int words = atoi(*cursor++);
  *next = cursor + words;
  int overrides = atoi(*cursor++);
  char **node = cursor + overrides;
  int is_cat = strcmp(*node, "cat") == 0;
  int ready[2], input[2];
  make_pipe(ready);
  if (is_cat) {
    make_pipe(input);
    if (fcntl(input[1], F_SETFD, FD_CLOEXEC) < 0) failed("fcntl");
  }
  pid_t pid = fork();
  if (pid < 0) failed("fork");
  if (pid == 0) {
    close(ready[0]);
    if (dup2(ready[1], STDOUT_FILENO) < 0) failed("redirect readiness");
    close(ready[1]);
    if (is_cat) {
      close(input[1]);
      if (dup2(input[0], STDIN_FILENO) < 0) failed("redirect cat input");
      close(input[0]);
    }
    while (cursor != node) {
      char *pair = *cursor++;
      char *value = strchr(pair, '=');
      *value = '\0';
      if (setenv(pair, value + 1, 1) < 0) failed("setenv");
    }
    if (is_cat) {
      execl("/bin/cat", "cat", (char *)NULL);
    } else {
      /* Reuse the now-consumed prefix before this node as its executable and child-mode argv. */
      node[-2] = binary;
      node[-1] = "child";
      **next = NULL;
      execv(binary, node - 2);
    }
    failed("exec holder child");
  }
  close(ready[1]);
  if (is_cat) {
    close(input[0]);
    if (write(input[1], "\n", 1) != 1) failed("send cat readiness byte");
  }
  char byte;
  if (read(ready[0], &byte, 1) != 1 || byte != '\n' ||
      (!is_cat && read(ready[0], &byte, 1) != 0)) {
    fputs("rollout holder child did not become ready\n", stderr);
    _exit(1);
  }
  close(ready[0]);
  return is_cat ? input[1] : -1;
}

static void await_disposal(void) {
  char byte;
  while (read(STDIN_FILENO, &byte, 1) > 0) {}
}

/*
 * The test runner's direct child stays alive to keep Bun's input pipe open. The writer's
 * immediate parent exits, and the direct child reaps it before releasing the writer.
 */
static pid_t detach_writer(void) {
  int released[2];
  make_pipe(released);
  pid_t launcher = fork();
  if (launcher < 0) failed("fork detached launcher");
  if (launcher > 0) {
    close(released[0]);
    int status;
    if (waitpid(launcher, &status, 0) < 0) failed("reap detached launcher");
    close(STDOUT_FILENO);
    close(released[1]);
    await_disposal();
    _exit(WIFEXITED(status) ? WEXITSTATUS(status) : 1);
  }

  close(released[1]);
  pid_t original_parent = getpid();
  pid_t writer = fork();
  if (writer < 0) failed("fork detached writer");
  if (writer > 0) _exit(0);

  char byte;
  if (read(released[0], &byte, 1) != 0) failed("wait for detachment");
  close(released[0]);
  return original_parent;
}

int main(int argc, char **argv) {
  (void)argc;
  pid_t original_parent = getppid();
  if (strcmp(argv[1], "detached") == 0) original_parent = detach_writer();
  char **next = argv + 2;
  int flags = strcmp(*next++, "r") == 0 ? O_RDONLY : O_WRONLY | O_APPEND | O_CREAT;
  int extra = atoi(*next++);
  int files = atoi(*next++);
  while (files-- > 0) {
    if (open(*next++, flags | O_CLOEXEC, 0666) < 0) failed("open rollout");
  }
  while (extra-- > 0) {
    if (open("/dev/null", O_RDONLY | O_CLOEXEC) < 0) failed("open extra descriptor");
  }

  int children = atoi(*next++);
  int *inputs = calloc((size_t)children, sizeof(*inputs));
  if (children > 0 && inputs == NULL) failed("allocate child inputs");
  for (int child = 0; child < children; child++) {
    inputs[child] = start_child(argv[0], &next);
  }
  /* No thread, child or rollout descriptor can start after reporting readiness. */
  if (strcmp(argv[1], "child") == 0) {
    putchar('\n');
  } else {
    printf("%ld %ld\n", (long)getpid(), (long)original_parent);
    while (*next != NULL) {
      fwrite(*next, 1, strlen(*next) + 1, stdout);
      next++;
    }
  }
  if (fclose(stdout) == EOF) failed("report readiness");

  /* EOF means disposal or the test runner's death. Native children share that EOF; cats get it from us. */
  await_disposal();
  for (int child = 0; child < children; child++) {
    if (inputs[child] >= 0) close(inputs[child]);
  }
  free(inputs);
  while (wait(NULL) > 0) {}
  return 0;
}
