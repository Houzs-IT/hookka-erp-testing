// Stands in for wrangler in the store-review setup tests: the commands the
// script runs, printed the way wrangler 4 prints them, over a JSON file. Making
// a Hyperdrive config logs in with its connection string, as Cloudflare does.
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const postgres = require("postgres");

const file = `${process.env.FAKE_CF_DIR}/cloudflare.json`;
const cf = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const command = args.filter((a) => !a.startsWith("-")).slice(0, args[0] === "r2" && args[2] === "lifecycle" ? 4 : args[0] === "kv" || args[0] === "r2" ? 3 : 2).join(" ");
const save = () => fs.writeFileSync(file, JSON.stringify(cf));
const table = (head, rows) => ["┌──┐", `│ ${head.join(" │ ")} │`, "├──┤", ...rows.map((r) => `│ ${r.join(" │ ")} │`), "└──┘"].join("\n");

cf.calls.push({
  command,
  account: process.env.CLOUDFLARE_ACCOUNT_ID ?? null,
  args,
  // What any user of the machine would see in the process list.
  visible: execFileSync("ps", ["-ww", "-o", "command=", "-p", String(process.pid)], { encoding: "utf8" }),
});
save();

async function main() {
  if (cf.fail === command) {
    console.error(`✘ [ERROR] refused: ${args.join(" ")}`);
    process.exit(1);
  }
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (command === "whoami") {
    if (cf.signedOut) process.exit(1);
    console.log(JSON.stringify({ loggedIn: true, accounts: [{ id: "a".repeat(32), name: "Other" }, { id: "b".repeat(32), name: "Ours" }] }, null, 2));
  } else if (command === "hyperdrive list") {
    const mine = account === "b".repeat(32) ? cf.hyperdrives : [];
    console.log("📋 Listing Hyperdrive configs");
    console.log(table(["id", "name"], mine.map((h) => [h.id, h.name])));
  } else if (command === "hyperdrive create") {
    const url = args[args.indexOf("--connection-string") + 1];
    const sql = postgres(url, { max: 1, ssl: false, onnotice() {} });
    const [{ who }] = await sql`SELECT current_user AS who`;
    await sql.end();
    cf.hyperdrives.push({ id: "c".repeat(32), name: args[2], login: who, url });
    save();
    console.log(`✅ Created new Hyperdrive PostgreSQL config: ${"c".repeat(32)}`);
  } else if (command === "hyperdrive get") {
    // As the real one: the address, never the password.
    const url = new URL(process.env.FAKE_LIVE_URL);
    console.log(JSON.stringify({ id: args[2], name: "live", origin: { host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), scheme: "postgres", user: url.username } }, null, 2));
  } else if (command === "kv namespace list") {
    console.log(JSON.stringify(cf.kv, null, 2));
  } else if (command === "kv namespace create") {
    cf.kv.push({ id: "d".repeat(32), title: args[3] });
    save();
    console.log("✨ Success!");
  } else if (command === "r2 bucket list") {
    console.log("Listing buckets...");
    console.log(cf.buckets.map((b) => `name:           ${b.name}\ncreation_date:  2026-01-01T00:00:00.000Z`).join("\n\n"));
  } else if (command === "r2 bucket create") {
    cf.buckets.push({ name: args[3], rules: [] });
    save();
  } else if (command === "r2 bucket lifecycle list") {
    const rules = cf.buckets.find((b) => b.name === args[4]).rules;
    console.log(rules.map((r) => `name:     ${r}\nenabled:  Yes`).join("\n\n"));
  } else if (command === "r2 bucket lifecycle add") {
    cf.buckets.find((b) => b.name === args[4]).rules.push(args[5]);
    save();
  } else {
    console.error(`the fake does not know: ${command}`);
    process.exit(1);
  }
}
main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
