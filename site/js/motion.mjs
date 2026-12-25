// Entrances: each part rises once as it comes into view. Without this module, or with
// reduced motion, everything is simply there.
export function startMotion() {
  const parts = [...document.querySelectorAll(".rise")];
  if (!("IntersectionObserver" in window) || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (const part of parts) part.style.setProperty("--i", String([...part.parentElement.children].filter(child => child.classList.contains("rise")).indexOf(part) % 6));
  document.documentElement.classList.add("moves");
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add("in");
      observer.unobserve(entry.target);
    }
  }, { rootMargin: "0px 0px -8% 0px" });
  for (const part of parts) observer.observe(part);
}
