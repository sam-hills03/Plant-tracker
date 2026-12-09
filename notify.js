const fs = require("fs");
const webpush = require("web-push");

const publicKey = process.env.VAPID_PUBLIC_KEY;
const privateKey = process.env.VAPID_PRIVATE_KEY;

if (!publicKey || !privateKey) {
  console.error("Missing VAPID_PUBLIC_KEY or VAPID_PRIVATE_KEY secrets.");
  process.exit(1);
}

webpush.setVapidDetails("mailto:plantcare@example.com", publicKey, privateKey);

const db = JSON.parse(fs.readFileSync("plants.json", "utf8"));
const subs = db.subscriptions || [];
const plants = db.plants || [];

if (subs.length === 0) {
  console.log("No push subscriptions registered yet. Exiting.");
  process.exit(0);
}

const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/London",
  year: "numeric",
  month: "2-digit",
  day: "2-digit"
}).format(new Date());

const month = parseInt(today.split("-")[1], 10);
const isGrowingSeason = month >= 3 && month <= 9; // March through September

const overdue = [];
const dueToday = [];
const fertDue = [];
const pestDue = [];

for (const p of plants) {
  if (p.next_water_due < today) {
    overdue.push(p.name);
  } else if (p.next_water_due === today) {
    dueToday.push(p.name);
  }

  if (p.fertilizer && p.fertilizer.active) {
    const allowedNow = p.fertilizer.year_round || isGrowingSeason;
    if (allowedNow && p.fertilizer.next_due <= today) {
      fertDue.push(p.name);
    }
  }

  if (p.pest_treatment && p.pest_treatment.active && p.pest_treatment.next_due <= today) {
    pestDue.push(`${p.name} (${p.pest_treatment.treatment_name})`);
  }
}

if (overdue.length === 0 && dueToday.length === 0 && fertDue.length === 0 && pestDue.length === 0) {
  console.log(`All caught up for ${today}! No notification sent.`);
  process.exit(0);
}

const lines = [];
if (overdue.length > 0) lines.push(`🚨 Overdue (${overdue.length}): ${overdue.join(", ")}`);
if (dueToday.length > 0) lines.push(`💧 Water today (${dueToday.length}): ${dueToday.join(", ")}`);
if (fertDue.length > 0) lines.push(`🧪 Feed due (${fertDue.length}): ${fertDue.join(", ")}`);
if (pestDue.length > 0) lines.push(`🪲 Pest treatment (${pestDue.length}): ${pestDue.join(", ")}`);

const payload = JSON.stringify({
  title: "🌿 Plant Care Check-In",
  body: lines.join("\n")
});

(async () => {
  const validSubs = [];
  let changed = false;

  for (const sub of subs) {
    try {
      await webpush.sendNotification(sub, payload);
      console.log("Sent notification to:", sub.endpoint.slice(0, 45) + "...");
      validSubs.push(sub);
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        console.log("Removing expired subscription.");
        changed = true;
      } else {
        console.error("Push error:", err.message);
        validSubs.push(sub);
      }
    }
  }

  if (changed) {
    db.subscriptions = validSubs;
    fs.writeFileSync("plants.json", JSON.stringify(db, null, 2) + "\n");
  }
})();
