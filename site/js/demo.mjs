// The demo page's seat estimator. It is built by script on purpose: an assistant can't
// use it, which is what the configured action in actions.json is for.
const mount = document.getElementById("estimator");
mount.className = "estimate";
mount.innerHTML = `<label>Plan<select id="plan"><option value="free">Free</option><option value="starter">Starter</option><option value="team" selected>Team</option></select></label>
<label>Seats<input id="seats" type="number" min="1" max="500" value="10" inputmode="numeric"></label>
<label>Billing<select id="billing"><option value="monthly">Monthly</option><option value="annual">Annual</option></select></label>
<output for="plan seats billing" aria-live="polite"></output>`;

const output = mount.querySelector("output");
const field = id => mount.querySelector(`#${id}`).value;
let latest = 0;

async function update() {
  const turn = ++latest;
  const query = new URLSearchParams({ plan: field("plan"), seats: field("seats"), billing: field("billing") });
  let text = "The estimate isn't available right now.";
  try {
    const response = await fetch(`/api/plan-estimate?${query}`);
    const answer = await response.json();
    if (response.status === 400) text = "Enter 1 to 500 seats.";
    else if (response.ok) text = answer.available ? `$${answer.dueEachPeriod.toLocaleString("en-US")} ${answer.billing === "annual" ? "a year" : "a month"}` : answer.note;
  } catch {
    // The sentence above says so.
  }
  if (turn === latest) output.textContent = text;
}
mount.addEventListener("input", update);
update();
