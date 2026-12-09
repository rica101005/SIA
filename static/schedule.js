const week = document.getElementById("week");
const rails = document.querySelectorAll(".rail");

// How far one press moves: as many whole day cards as currently fit, at least one
function step() {
  const card = week.querySelector(".day");
  if (!card) return week.clientWidth;
  const width = card.getBoundingClientRect().width + 8;  // card + gap
  return Math.max(Math.floor(week.clientWidth / width), 1) * width;
}

// The arrows are only useful when there is something off-screen to reach
function updateRails() {
  const overflowing = week.scrollWidth - week.clientWidth > 2;
  const atStart = week.scrollLeft <= 2;
  const atEnd = week.scrollLeft >= week.scrollWidth - week.clientWidth - 2;
  rails.forEach(rail => {
    const forward = rail.dataset.dir === "1";
    rail.hidden = !overflowing;
    rail.disabled = forward ? atEnd : atStart;
  });
}

rails.forEach(rail => {
  rail.addEventListener("click", () => {
    week.scrollBy({ left: Number(rail.dataset.dir) * step(), behavior: "smooth" });
  });
});

week.addEventListener("scroll", updateRails, { passive: true });
window.addEventListener("resize", updateRails);

// Open on today rather than on Monday, when today is in the week being shown
const today = week.querySelector("[data-today]");
if (today) week.scrollLeft = today.offsetLeft - week.offsetLeft;
updateRails();
