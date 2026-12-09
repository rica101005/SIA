const boxes = document.querySelectorAll(".days input[type=checkbox]");
const hours = document.querySelector(".day-hours");

function rowFor(box) {
  return hours.querySelector(`.day-time[data-day="${box.dataset.day}"]`);
}

// A day's hours exist only while that day is ticked. Disabled inputs are not
// submitted, so a hidden row can never send times the server has to ignore.
function sync(box, copyFrom) {
  const row = rowFor(box);
  row.hidden = !box.checked;
  row.querySelectorAll("input").forEach(input => { input.disabled = !box.checked; });
  // A newly ticked day starts from the last day you set, since most weeks repeat
  // a time before they vary it. The note is left blank: a room usually differs.
  if (box.checked && copyFrom) {
    row.querySelectorAll("input[type=time]").forEach((input, i) => { input.value = copyFrom[i]; });
  }
}

// The times already on screen, reading down the week from Monday
function lastSetTimes(before) {
  let found = null;
  for (const box of boxes) {
    if (box === before) break;
    if (box.checked) found = [...rowFor(box).querySelectorAll("input[type=time]")].map(i => i.value);
  }
  return found;
}

boxes.forEach(box => {
  box.addEventListener("change", () => {
    sync(box, box.checked ? lastSetTimes(box) : null);
    if (box.checked) rowFor(box).querySelector("input[type=time]").focus();
  });
  sync(box);
});
