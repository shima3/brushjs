/* Does getpid() give the ID of the parent in a signal handler of a child just
   after fork? On macOS it sometimes does, which made one Ctrl-C end ShlJS.

   cc fork-getpid.c -o /tmp/fork-getpid && /tmp/fork-getpid */
#include <signal.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>

static pid_t self;
static int fds[2];

static void handler(int sig) {
  (void)sig;
  if (getppid() == self) { /* in a child */
    char c = getpid() == self ? 'w' : 'r';
    (void)!write(fds[1], &c, 1);
  }
}

int main(void) {
  /* The signals go to the whole process group: let it be one of our own. */
  pid_t p = fork();
  if (p != 0) {
    int status;
    waitpid(p, &status, 0);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 2;
  }
  setpgid(0, 0);
  self = getpid();
  if (pipe(fds) != 0) return 2;
  signal(SIGINT, handler);

  pid_t sender = fork();
  if (sender == 0) {
    signal(SIGINT, SIG_IGN);
    while (getppid() == self) {
      kill(0, SIGINT);
      usleep(150);
    }
    _exit(0);
  }
  pid_t reader = fork();
  if (reader == 0) { /* reads while the others write, as a pipe is small */
    signal(SIGINT, SIG_IGN);
    close(fds[1]);
    int right = 0, wrong = 0;
    char c;
    while (read(fds[0], &c, 1) == 1) c == 'w' ? wrong++ : right++;
    printf("handlers in a child: %d with its own ID, %d with the ID of the parent\n", right, wrong);
    fflush(stdout);
    _exit(wrong ? 1 : 0);
  }
  for (int i = 0; i < 20000; i++) {
    pid_t child = fork();
    if (child == 0) _exit(0);
    while (waitpid(child, NULL, 0) < 0) {}
  }
  kill(sender, SIGKILL);
  while (waitpid(sender, NULL, 0) < 0) {}
  close(fds[1]);
  int status;
  while (waitpid(reader, &status, 0) < 0) {}
  return WIFEXITED(status) ? WEXITSTATUS(status) : 2;
}
