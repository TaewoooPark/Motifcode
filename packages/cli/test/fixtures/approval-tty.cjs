// Simulate tty detection for the CLI process test while keeping its two output streams separate.
process.stdin.isTTY = true;
process.stdin.setRawMode = function (enabled) {
  this.isRaw = enabled;
  return this;
};
process.stderr.isTTY = true;
