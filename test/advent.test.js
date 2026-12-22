import test from "node:test";
import assert from "node:assert/strict";
import { prepareAdventCalendar, readWithAdventCalendar } from "../src/android.js";
import { CheckError } from "../src/extraction.js";

const node = (id, text = "", extra = {}) => ({ "resource-id": id, text, ...extra });
const clickable = (id, description) => node(id, "", {
  "content-desc": description, interactions: ["CLICKABLE", "FOCUSABLE"],
});
const homeLink = clickable("b30-CouponsLink", "Cupões");
const home = [homeLink, node("l1-783_1-GamingCarousel", "", { hidden: true, "off-screen": true })];
const bannerLink = clickable(undefined, "Natal Cartão Contiente - Descobrir o prémio");
const banner = [
  node("l1-352_1-GamingCarousel"), node("l1-352_1-b10-carouselGamingCampaigns"),
  node("l1-352_1-b10-l2-603_0-XmasContent", "", { children: [bannerLink] }), bannerLink,
  node("l1-352_1-b10-l2-603_0-b9-XmasBanner"),
];
const calendar = node("ChristmasCalendar");
const instruction = node(undefined, "Toque no dia de hoje para receber o seu presente");
const door = day => clickable(`b2-House${day}`, "ChristmasCalendar?FromMenuMore=false#");
const doors = Array.from({ length: 24 }, (_, i) => door(24 - i));
const game = [calendar, node("b2-xmascalendar"), ...doors, instruction];
const award = node("b2-AwardTitleHolder", "Ganhou 20% em Bacalhau Inteiro Seco");
const close = node("b2-CloseXmasPrize2", "\ue981");
const reward = [calendar, close, award];

function deviceAt(initial, rewardScreen = reward, afterClose = home) {
  let screen = initial;
  const taps = [];
  return {
    taps,
    show(nodes) { screen = nodes; },
    read: async () => screen,
    async waitFor(predicate) {
      if (!predicate(screen)) throw new CheckError("LAYOUT_CHANGED");
      return screen;
    },
    async tap(target) {
      assert.ok(screen.includes(target), "The control must belong to the current screen");
      if (banner.includes(target)) { taps.push("banner"); screen = game; }
      else if (target === close) { taps.push("close"); screen = afterClose; }
      else if (/^b2-House\d+$/.test(target["resource-id"])) {
        taps.push(target["resource-id"]);
        screen = rewardScreen;
      } else assert.fail("Unexpected Advent control");
    },
  };
}

test("The home banner and the automatic calendar claim exactly today's Lisbon door", async () => {
  for (let day = 1; day <= 24; day++) {
    const now = day === 1 ? new Date("2026-11-30T23:15:00-01:00") : new Date(Date.UTC(2026, 11, day));
    const device = deviceAt(day === 1 ? [homeLink, ...banner] : game);
    const taps = [...(day === 1 ? ["banner"] : []), `b2-House${day}`, "close"];
    await prepareAdventCalendar(device, now);
    assert.deepEqual(device.taps, taps);
    assert.equal(await device.read(), home);
    await prepareAdventCalendar(device, now);
    assert.deepEqual(device.taps, taps, "Rechecking a completed home must not reopen a door");
  }
});

test("A reward already open can close without tapping the door again", async () => {
  const now = new Date("2026-12-01T10:00:00Z");
  const device = deviceAt(reward);
  await prepareAdventCalendar(device, now);
  assert.deepEqual(device.taps, ["close"]);
  assert.equal(await device.read(), home);
  const stuck = deviceAt(reward, reward, reward);
  await assert.rejects(prepareAdventCalendar(stuck, now), { code: "LAYOUT_CHANGED" });
  assert.deepEqual(stuck.taps, ["close"]);
});

test("A home navigation link alone does not establish that the account already claimed", async () => {
  const device = deviceAt([homeLink, ...banner]);
  const wait = device.waitFor;
  device.waitFor = predicate => {
    assert.ok(!predicate([homeLink]), "The gaming carousel has not loaded");
    device.waitFor = wait;
    return wait(predicate);
  };
  await prepareAdventCalendar(device, new Date("2026-12-01T10:00:00Z"));
  assert.deepEqual(device.taps, ["banner", "b2-House1", "close"]);
});

test("A settled home without a campaign carousel continues with the normal refresh", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-01T10:00:00Z") });
  const device = deviceAt([homeLink]);
  device.waitFor = async predicate => {
    const screen = await device.read();
    assert.equal(predicate(screen), false);
    t.mock.timers.tick(15001);
    assert.equal(predicate(screen), true);
    return screen;
  };
  await prepareAdventCalendar(device);
  assert.deepEqual(device.taps, []);
});

test("A calendar appearing mid-refresh restarts collection after the verified reward", async () => {
  const device = deviceAt(home);
  const rewards = [];
  let reads = 0;
  const result = await readWithAdventCalendar(device, async reader => {
    if (++reads === 1) device.show(game);
    await reader.waitFor(() => true);
    return "new coupon list";
  }, { onReward: title => rewards.push(title), now: new Date("2026-12-12T10:00:00Z") });
  assert.equal(result, "new coupon list");
  assert.equal(reads, 2);
  assert.deepEqual(rewards, [award.text]);
  assert.deepEqual(device.taps, ["b2-House12", "close"]);
});

test("A stalled Advent reward lets the coupon refresh resume after reopening Home", async t => {
  const stillAdvertising = [homeLink, ...banner];
  for (const [screen, expectedBacks] of [[stillAdvertising, 0], [game, 1]]) {
    await t.test(expectedBacks ? "Restart opens the calendar again" : "Restart opens Home", async () => {
      const device = deviceAt(stillAdvertising, game);
      let restarts = 0;
      let backs = 0;
      device.restartApp = async () => {
        restarts++;
        device.show(screen);
      };
      device.back = async () => {
        backs++;
        device.show(stillAdvertising);
      };
      const rewards = [];
      let unconfirmed = 0;
      const result = await readWithAdventCalendar(device, async reader => {
        await reader.waitFor(nodes => nodes.includes(homeLink));
        return "verified coupons";
      }, {
        onReward: title => rewards.push(title),
        onUnconfirmed: () => unconfirmed++,
        now: new Date("2026-12-10T09:00:00Z"),
      });

      assert.equal(result, "verified coupons");
      assert.equal(restarts, 1);
      assert.equal(backs, expectedBacks);
      assert.equal(unconfirmed, 1);
      assert.deepEqual(rewards, []);
      assert.deepEqual(device.taps, ["banner", "b2-House10"]);
    });
  }
});

test("Dates outside the 2026 Advent campaign leave the calendar alone", async () => {
  for (const now of ["2026-11-30T23:59:59Z", "2026-12-25T00:00:00Z", "2027-12-01T10:00:00Z"]) {
    const device = deviceAt(game);
    await prepareAdventCalendar(device, new Date(now));
    assert.deepEqual(device.taps, []);
  }
});

test("Incomplete calendars and ambiguous, hidden or missing day controls cannot claim a reward", async () => {
  const now = new Date("2026-12-01T09:00:00Z");
  const withoutToday = game.filter(n => n["resource-id"] !== "b2-House1");
  for (const screen of [
    game.filter(n => n !== instruction), game.filter(n => n !== calendar),
    [...game, door(1)], withoutToday, [...withoutToday, { ...door(1), hidden: true }],
  ]) {
    const device = deviceAt(screen);
    await assert.rejects(prepareAdventCalendar(device, now), { code: "LAYOUT_CHANGED" });
    assert.deepEqual(device.taps, []);
  }
});

test("A day tap needs a visible award title and close control to confirm the reward", async () => {
  for (const screen of [
    [calendar, close, { ...award, text: "" }], [calendar, close, { ...award, hidden: true }],
    [calendar, award], home,
  ]) {
    const device = deviceAt(game, screen);
    await assert.rejects(prepareAdventCalendar(device, new Date("2026-12-12T10:00:00Z")), { code: "ADVENT_REWARD_UNCONFIRMED" });
    assert.deepEqual(device.taps, ["b2-House12"]);
  }
  // A blank popup can cover the calendar after the tap. The app is still in front, so recovery restarts it.
  const blankPopup = deviceAt(game, [node("pt.continente.ContinenteTelemovel:id/action_bar_root"), node("reactContainer")]);
  await assert.rejects(prepareAdventCalendar(blankPopup, new Date("2026-12-12T10:00:00Z")), { code: "ADVENT_REWARD_UNCONFIRMED" });
  const unexpected = deviceAt(game, [node("unexpected")]);
  await assert.rejects(prepareAdventCalendar(unexpected, new Date("2026-12-12T10:00:00Z")), { code: "LAYOUT_CHANGED" });
});
