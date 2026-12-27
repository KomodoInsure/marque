// The embedded comparison already sits alongside the demo. Give visitors who
// opened the standalone page a direct route back to the assistant prompt.
if (window.top === window) {
  const link = document.querySelector("header a");
  link.href = "/#try";
}
