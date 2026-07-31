"use strict";

/* =======================================================================
   TIME HELPERS
   All internal scheduling is done in minutes-since-midnight (0-1439).
   ======================================================================= */

function parseHM(hm) {
  if (!hm) return null;
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
}

function fmtHM(mins) {
  mins = ((mins % 1440) + 1440) % 1440;
  let h = Math.floor(mins / 60);
  const m = mins % 60;
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${String(m).padStart(2, "0")} ${ampm}`;
}

function fmtRange(startAbs, endAbs) {
  return `${fmtHM(startAbs)} – ${fmtHM(endAbs)}`;
}

function fmtDate(d) {
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function daysBetween(a, b) {
  const MS = 24 * 60 * 60 * 1000;
  const da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  const db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((db - da) / MS);
}

/* =======================================================================
   SCHEDULER ENGINE
   Operates on "day-relative minutes" where 0 = wake-up time, so an awake
   window that crosses midnight (e.g. wake 06:00, sleep 23:30) is just a
   flat [0, duration) range with no wraparound headaches. Blocks carry an
   `abs` start (real clock minutes, for display) alongside `rel`.
   ======================================================================= */

const DIFF_WEIGHT = { hard: 300, medium: 200, easy: 100 };
const DIFF_LEN    = { hard: 55, medium: 45, easy: 35 };     // learning session length
const DIFF_MIN_TOTAL = { hard: 110, medium: 70, easy: 40 }; // minutes needed for "full coverage"
const DIFF_REPEAT = { hard: 3, medium: 2, easy: 1 };        // copies in the weighted queue

function buildTopicQueue(subjects) {
  const flat = [];
  subjects.forEach((s) => {
    s.topics.forEach((t) => {
      flat.push({
        id: `${s.name}::${t.name}`,
        subject: s.name,
        name: t.name,
        difficulty: t.difficulty,
        weak: !!t.weak,
      });
    });
  });
  flat.forEach((t) => {
    t.priority = (t.weak ? 1000 : 0) + DIFF_WEIGHT[t.difficulty];
  });
  flat.sort((a, b) => b.priority - a.priority);

  // weighted round-robin queue: harder / weaker topics recur more often
  const weighted = [];
  flat.forEach((t) => {
    let copies = DIFF_REPEAT[t.difficulty] + (t.weak ? 1 : 0);
    for (let i = 0; i < copies; i++) weighted.push(t);
  });
  return { flat, weighted };
}

/**
 * Compute the fixed (non-study) blocks for one calendar day.
 * Returns an array of {relStart, relEnd, label, cat} within [0, awakeMinutes).
 */
function buildFixedBlocks(date, routine) {
  const { wake, sleep, hasCollege, collegeStart, collegeEnd,
          hasCoaching, coachingStart, coachingEnd, travelTime } = routine;

  const awakeMinutes = (((sleep - wake) + 1440) % 1440) || 1440;
  const dow = date.getDay(); // 0 Sun .. 6 Sat
  const isWeekday = dow >= 1 && dow <= 5;

  const blocks = [];
  const toRel = (absClock) => ((absClock - wake) + 1440) % 1440;

  // Breakfast
  blocks.push({ relStart: 30, relEnd: 60, label: "Breakfast", cat: "meal" });

  // Outings (college / coaching) + attached travel
  const outings = [];
  if (hasCollege && isWeekday && collegeStart != null && collegeEnd != null) {
    outings.push({ relStart: toRel(collegeStart), relEnd: toRel(collegeEnd), label: "College / School" });
  }
  if (hasCoaching && coachingStart != null && coachingEnd != null) {
    outings.push({ relStart: toRel(coachingStart), relEnd: toRel(coachingEnd), label: "Coaching" });
  }
  const travelEach = outings.length ? Math.round((travelTime || 0) / outings.length / 2) : 0;
  outings.forEach((o) => {
    if (travelEach > 0) {
      blocks.push({ relStart: Math.max(0, o.relStart - travelEach), relEnd: o.relStart, label: "Travel", cat: "routine" });
      blocks.push({ relStart: o.relEnd, relEnd: Math.min(awakeMinutes, o.relEnd + travelEach), label: "Travel", cat: "routine" });
    }
    blocks.push({ relStart: o.relStart, relEnd: o.relEnd, label: o.label, cat: "routine" });
  });

  // Lunch — default 13:00, nudged after any outing it collides with
  let lunchRel = toRel(13 * 60);
  outings.forEach((o) => {
    if (lunchRel >= o.relStart - 15 && lunchRel <= o.relEnd) lunchRel = o.relEnd + 10;
  });
  lunchRel = Math.max(0, Math.min(lunchRel, awakeMinutes - 30));
  blocks.push({ relStart: lunchRel, relEnd: lunchRel + 30, label: "Lunch", cat: "meal" });

  // Dinner — 2h before sleep
  let dinnerRel = Math.max(0, awakeMinutes - 120);
  blocks.push({ relStart: dinnerRel, relEnd: Math.min(awakeMinutes, dinnerRel + 30), label: "Dinner", cat: "meal" });

  blocks.forEach((b) => {
    b.relStart = Math.max(0, Math.min(b.relStart, awakeMinutes));
    b.relEnd = Math.max(b.relStart, Math.min(b.relEnd, awakeMinutes));
    b.cat = b.cat || "meal";
  });
  blocks.sort((a, b) => a.relStart - b.relStart);

  return { blocks, awakeMinutes };
}

/** Find free gaps between sorted fixed blocks, within [0, awakeMinutes). */
function findGaps(blocks, awakeMinutes) {
  const gaps = [];
  let cursor = 0;
  blocks.forEach((b) => {
    if (b.relStart > cursor) gaps.push({ start: cursor, end: b.relStart });
    cursor = Math.max(cursor, b.relEnd);
  });
  if (cursor < awakeMinutes) gaps.push({ start: cursor, end: awakeMinutes });
  return gaps.filter((g) => g.end - g.start >= 15);
}

/**
 * Fill a set of gaps with study sessions pulled from `getNextTopic()`.
 * mode: "learning" | "revision" | "final"
 * Returns { rows: [{relStart, relEnd, label, cat, minutes}], studyMinutes, exerciseDone }
 */
function fillDay(gaps, getNextTopic, opts) {
  const rows = [];
  let studyMinutes = 0;
  let exercisePlaced = opts.exerciseAlreadyPlaced;
  let sessionsSinceWater = 0;
  let slotCounter = 0;

  gaps.forEach((gap) => {
    let t = gap.start;
    const end = gap.end;

    // drop exercise into the first roomy gap of the day
    if (!exercisePlaced && end - t >= 45) {
      const exLen = 25;
      rows.push({ relStart: t, relEnd: t + exLen, label: "Exercise", cat: "rest" });
      t += exLen;
      exercisePlaced = true;
      if (end - t >= 10) { rows.push({ relStart: t, relEnd: t + 5, label: "Water Break", cat: "rest" }); t += 5; }
    }

    while (end - t >= 20) {
      const topic = getNextTopic();
      if (!topic) {
        rows.push({ relStart: t, relEnd: end, label: "Buffer / Catch-up", cat: "rest" });
        t = end;
        break;
      }
      const remaining = end - t;
      let len = Math.min(topic.sessionLen, remaining);
      if (remaining - len < 20 && remaining - len > 0) len = remaining; // absorb tiny leftovers
      const label = `${topic.label} — ${topic.subject}: ${topic.name}`;
      rows.push({
        relStart: t, relEnd: t + len, label, cat: topic.cat,
        minutes: len, topicId: topic.id, checkable: true,
      });
      studyMinutes += len;
      t += len;
      slotCounter++;
      sessionsSinceWater++;

      if (t >= end) break;

      // break cadence: water break every ~2 sessions, short break otherwise
      if (sessionsSinceWater >= 2 && end - t >= 10) {
        rows.push({ relStart: t, relEnd: t + 5, label: "Water Break", cat: "rest" });
        t += 5;
        sessionsSinceWater = 0;
      } else if (end - t >= 10) {
        rows.push({ relStart: t, relEnd: t + 10, label: "Short Break", cat: "rest" });
        t += 10;
      }
    }
    if (end - t > 0 && end - t < 20) {
      rows.push({ relStart: t, relEnd: end, label: "Buffer", cat: "rest" });
    }
  });

  return { rows, studyMinutes, exercisePlaced };
}

/**
 * Master scheduler.
 * inputs: { currentDate, examDate, examTime, studyHoursCap, routine, subjects }
 * returns full plan object used by the renderer.
 */
function generatePlan(inputs) {
  const { currentDate, examDate, routine, subjects, studyHoursCap } = inputs;
  const prepDays = Math.max(1, daysBetween(currentDate, examDate)); // days of prep before exam date
  const { flat, weighted } = buildTopicQueue(subjects);

  const reservedCount = prepDays >= 6 ? 3 : prepDays >= 4 ? 2 : (prepDays <= 3 ? prepDays : 0);
  const mockEnabled = prepDays > 30;

  // weighted round-robin cursor, shared across all non-reserved days
  let wIdx = 0;
  const nextLearningTopic = () => {
    if (!weighted.length) return null;
    const t = weighted[wIdx % weighted.length];
    wIdx++;
    const isPractice = wIdx % 3 === 0;
    return {
      id: t.id, subject: t.subject, name: t.name,
      sessionLen: DIFF_LEN[t.difficulty],
      cat: isPractice ? "practice" : (t.weak ? "weak" : "learning"),
      label: isPractice ? "Practice Session" : (t.weak ? "Learning (Weak Topic)" : "Learning Session"),
    };
  };

  // revision cursor for reserved final days — cycles hard/weak topics only (fallback to all)
  const priorityOnly = flat.filter((t) => t.weak || t.difficulty === "hard");
  const revisionPool = priorityOnly.length ? priorityOnly : flat;
  let rIdx = 0;
  const nextRevisionTopic = () => {
    if (!revisionPool.length) return null;
    const t = revisionPool[rIdx % revisionPool.length];
    rIdx++;
    return {
      id: t.id, subject: t.subject, name: t.name,
      sessionLen: 30,
      cat: t.weak ? "weak" : "revision",
      label: "Revision",
    };
  };

  const days = [];
  const topicMinutesLogged = {}; // id -> minutes actually scheduled (for coverage report)
  flat.forEach((t) => (topicMinutesLogged[t.id] = 0));

  for (let i = 0; i < prepDays; i++) {
    const date = addDays(currentDate, i);
    const isReserved = i >= prepDays - reservedCount;
    const { blocks: fixedBlocks, awakeMinutes } = buildFixedBlocks(date, routine);
    const gaps = findGaps(fixedBlocks, awakeMinutes);

    // cap total study minutes today at the user's declared availability
    let capLeft = Math.round(studyHoursCap * 60);
    const cappedGaps = [];
    for (const g of gaps) {
      const len = g.end - g.start;
      if (capLeft <= 0) break;
      if (len <= capLeft) { cappedGaps.push(g); capLeft -= len; }
      else { cappedGaps.push({ start: g.start, end: g.start + capLeft }); capLeft = 0; }
    }
    // leftover (uncapped) gap time becomes explicit free/rest time
    const leftoverRows = [];
    gaps.forEach((g) => {
      const used = cappedGaps.find((c) => c.start === g.start);
      const usedEnd = used ? used.end : g.start;
      if (usedEnd < g.end) leftoverRows.push({ relStart: usedEnd, relEnd: g.end, label: "Free Time / Rest", cat: "rest" });
    });

    let dayType, filled;
    if (isReserved) {
      dayType = "revision";
      filled = fillDay(cappedGaps, nextRevisionTopic, { exerciseAlreadyPlaced: false });
    } else {
      dayType = mockEnabled && i > 0 && i % 7 === 0 ? "mock" : "learning";
      filled = fillDay(cappedGaps, nextLearningTopic, { exerciseAlreadyPlaced: false });
      if (dayType === "mock") {
        // convert the last study row of the day into a mock-test block if long enough
        const idx = [...filled.rows].reverse().findIndex((r) => r.checkable);
        if (idx !== -1) {
          const realIdx = filled.rows.length - 1 - idx;
          filled.rows[realIdx] = {
            ...filled.rows[realIdx],
            label: "Weekly Mock Test",
            cat: "mock",
            checkable: true,
          };
        }
      }
    }

    filled.rows.forEach((r) => {
      if (r.topicId) topicMinutesLogged[r.topicId] += (r.minutes || (r.relEnd - r.relStart));
    });

    // merge, convert to absolute clock time, sort
    const allRows = [...fixedBlocks, ...filled.rows, ...leftoverRows].sort((a, b) => a.relStart - b.relStart);
    const wakeAbs = routine.wake;
    const toAbs = (rel) => wakeAbs + rel;

    const rows = [
      { time: fmtHM(wakeAbs), sortKey: -1, label: "Wake Up", cat: "routine" },
      ...allRows.map((r) => ({
        time: fmtRange(toAbs(r.relStart), toAbs(r.relEnd)),
        sortKey: r.relStart,
        label: r.label,
        cat: r.cat,
        checkable: !!r.checkable,
        topicId: r.topicId || null,
        minutes: r.minutes || (r.relEnd - r.relStart),
      })),
      { time: fmtHM(toAbs(awakeMinutes)), sortKey: awakeMinutes + 0.5, label: "Sleep", cat: "routine" },
    ].sort((a, b) => a.sortKey - b.sortKey);

    days.push({
      date, dayType,
      isReserved,
      rows,
      studyMinutes: filled.studyMinutes,
      sleepHours: awakeMinutes ? Math.round(((1440 - awakeMinutes) / 60) * 10) / 10 : 0,
    });
  }

  return { days, prepDays, reservedCount, mockEnabled, flat, topicMinutesLogged };
}

/* =======================================================================
   REPORTING HELPERS (pure -- also unit-testable)
   ======================================================================= */

function computeCoverage(plan) {
  return plan.flat.map((t) => {
    const needed = DIFF_MIN_TOTAL[t.difficulty] + (t.weak ? 30 : 0);
    const logged = plan.topicMinutesLogged[t.id] || 0;
    let status = "full";
    if (logged < needed * 0.5) status = "partial";
    else if (logged < needed) status = "basic";
    return Object.assign({}, t, { needed: needed, logged: logged, status: status });
  });
}

function computeReadiness(plan, coverage, routine) {
  const fullRatio = coverage.length ? coverage.filter((c) => c.status === "full").length / coverage.length : 1;
  const basicOrBetter = coverage.length ? coverage.filter((c) => c.status !== "partial").length / coverage.length : 1;
  const sleepHrs = plan.days.length ? plan.days[0].sleepHours : 8;
  const sleepScore = Math.min(1, sleepHrs / 7);
  const reservedScore = plan.reservedCount > 0 ? 1 : 0.4;
  const weakList = coverage.filter((c) => c.weak);
  const weakScore = weakList.length ? weakList.filter((c) => c.status !== "partial").length / weakList.length : 1;

  const score = Math.round(
    fullRatio * 40 + basicOrBetter * 15 + sleepScore * 15 + reservedScore * 10 + weakScore * 20
  );
  return Math.max(5, Math.min(100, score));
}

function buildExamDayPlan(inputs, plan) {
  const routine = inputs.routine;
  const examTime = inputs.examTime;
  const wakeAbs = routine.wake;
  const reportAbs = examTime != null ? examTime - 60 : (routine.hasCollege && routine.collegeStart != null ? routine.collegeStart : wakeAbs + 240);
  const travelBuf = routine.travelTime ? Math.max(20, Math.round(routine.travelTime / 2)) : 30;
  const leaveAbs = reportAbs - travelBuf;

  const items = [
    { t: fmtHM(wakeAbs), label: "Wake up -- same time as always, no all-nighters" },
    { t: fmtHM(wakeAbs + 30), label: "Light breakfast -- familiar food, nothing new or heavy" },
    { t: fmtHM(wakeAbs + 60), label: "Light revision -- formula sheet and weak-topic quick review only, 30-40 min" },
    { t: fmtHM(Math.max(wakeAbs + 105, leaveAbs - 10)), label: "Pack bag, re-check documents" },
    { t: fmtHM(leaveAbs), label: "Leave for exam centre" },
    { t: fmtHM(reportAbs), label: "Reporting time at the centre" },
  ];
  if (examTime != null) items.push({ t: fmtHM(examTime), label: "Exam starts" });

  return {
    items: items,
    documents: ["Admit card / hall ticket", "Photo ID proof", "Recent passport-size photo (if required)", "Fee receipt (if applicable)"],
    carry: ["Pens, pencils, eraser, sharpener (spares of each)", "Geometry box / calculator if permitted", "Transparent water bottle", "Analog wristwatch if phones aren't allowed", "A light snack for after the exam"],
    strategy: [
      "Skim the full paper in the first few minutes and mark easy questions.",
      "Attempt known/easy questions first to secure quick marks and build momentum.",
      "Allocate time per section proportional to its marks, not just difficulty.",
      "Leave 10-15 minutes at the end to review answers and check for omissions.",
    ],
    stress: [
      "Box breathing for one minute if you feel rushed: inhale 4s, hold 4s, exhale 4s, hold 4s.",
      "If a question stalls you, move on and return to it later -- don't let one question eat your time.",
      "Remind yourself: you've followed a plan for this. Trust the preparation.",
    ],
    motivation: "You didn't just hope for this result -- you scheduled for it. Walk in and collect what you're owed.",
  };
}

/* Node test-harness export (no effect in the browser) */
if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseHM, fmtHM, addDays, daysBetween, buildTopicQueue, buildFixedBlocks, findGaps, fillDay, generatePlan, computeCoverage, computeReadiness, buildExamDayPlan };
}

/* =======================================================================
   BROWSER UI -- only runs when a document exists
   ======================================================================= */
if (typeof document !== "undefined") {
(function () {

  const CAT_LABEL = {
    learning: "Learning", weak: "Weak Topic", practice: "Practice", revision: "Revision",
    mock: "Mock Test", rest: "Rest", meal: "Meal", routine: "Routine",
  };
  const CAT_CLASS = {
    learning: "cat-learning", weak: "cat-weak", practice: "cat-practice", revision: "cat-revision",
    mock: "cat-mock", rest: "cat-rest", meal: "cat-meal", routine: "cat-routine",
  };
  const DAYTYPE_TAG = { learning: "Learning", revision: "Revision Focus", mock: "Mock Test Day" };

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  const state = { subjectCount: 0, lastPlan: null, lastInputs: null };

  /* ---------- STEP NAVIGATION ---------- */
  function goToStep(n) {
    $$(".step").forEach((s) => s.classList.toggle("is-active", Number(s.dataset.step) === n));
    $$(".step-tab").forEach((t) => {
      const ts = Number(t.dataset.step);
      t.classList.toggle("is-active", ts === n);
      t.classList.toggle("is-done", ts < n);
    });
    if (n === 4) buildReview();
    $("#intake").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function currentStepValid(n) {
    if (n === 1) {
      return $("#currentDate").value && $("#examDate").value && $("#studyHours").value &&
        new Date($("#examDate").value) >= new Date($("#currentDate").value);
    }
    if (n === 2) {
      return $("#wakeTime").value && $("#sleepTime").value;
    }
    if (n === 3) {
      const subs = collectSubjects();
      return subs.length > 0 && subs.every((s) => s.name && s.topics.length > 0 && s.topics.every((t) => t.name));
    }
    return true;
  }

  $$(".next-step").forEach((btn) =>
    btn.addEventListener("click", () => {
      const cur = Number(btn.closest(".step").dataset.step);
      if (!currentStepValid(cur)) {
        alert("Please fill in the required fields on this step before continuing.");
        return;
      }
      goToStep(cur + 1);
    })
  );
  $$(".prev-step").forEach((btn) =>
    btn.addEventListener("click", () => goToStep(Number(btn.closest(".step").dataset.step) - 1))
  );
  $$(".step-tab").forEach((tab) =>
    tab.addEventListener("click", () => goToStep(Number(tab.dataset.step)))
  );

  /* ---------- STEP 2 conditional fields ---------- */
  $("#hasCollege").addEventListener("change", (e) => {
    $("#collegeFields").hidden = !e.target.checked;
    $("#collegeStart").required = e.target.checked;
    $("#collegeEnd").required = e.target.checked;
  });
  $("#hasCoaching").addEventListener("change", (e) => {
    $("#coachingFields").hidden = !e.target.checked;
  });

  /* ---------- STEP 3 subjects/topics ---------- */
  const subjectTpl = $("#subjectTpl");
  const topicTpl = $("#topicTpl");

  function addTopicRow(topicsEl) {
    const node = topicTpl.content.firstElementChild.cloneNode(true);
    node.querySelector(".remove-topic").addEventListener("click", () => node.remove());
    topicsEl.appendChild(node);
  }

  function addSubjectCard() {
    const node = subjectTpl.content.firstElementChild.cloneNode(true);
    const topicsEl = node.querySelector(".topics");
    node.querySelector(".remove-subject").addEventListener("click", () => node.remove());
    node.querySelector(".add-topic").addEventListener("click", () => addTopicRow(topicsEl));
    addTopicRow(topicsEl);
    $("#subjectsWrap").appendChild(node);
    state.subjectCount++;
  }
  $("#addSubjectBtn").addEventListener("click", addSubjectCard);
  addSubjectCard();

  function collectSubjects() {
    return $$(".subject-card").map((card) => ({
      name: card.querySelector(".subject-name").value.trim(),
      topics: $$(".topic-row", card).map((row) => ({
        name: row.querySelector(".topic-name").value.trim(),
        difficulty: row.querySelector(".topic-difficulty").value,
        weak: row.querySelector(".topic-weak").checked,
      })).filter((t) => t.name),
    })).filter((s) => s.name);
  }

  /* ---------- STEP 4 review ---------- */
  function gatherInputs() {
    const currentDate = new Date($("#currentDate").value + "T00:00:00");
    const examDate = new Date($("#examDate").value + "T00:00:00");
    const examTimeVal = $("#examTime").value;
    const routine = {
      wake: parseHM($("#wakeTime").value),
      sleep: parseHM($("#sleepTime").value),
      hasCollege: $("#hasCollege").checked,
      collegeStart: $("#hasCollege").checked ? parseHM($("#collegeStart").value) : null,
      collegeEnd: $("#hasCollege").checked ? parseHM($("#collegeEnd").value) : null,
      hasCoaching: $("#hasCoaching").checked,
      coachingStart: $("#hasCoaching").checked ? parseHM($("#coachingStart").value) : null,
      coachingEnd: $("#hasCoaching").checked ? parseHM($("#coachingEnd").value) : null,
      travelTime: Number($("#travelTime").value) || 0,
    };
    return {
      currentDate: currentDate,
      examDate: examDate,
      examTime: examTimeVal ? parseHM(examTimeVal) : null,
      studyHoursCap: Number($("#studyHours").value) || 4,
      routine: routine,
      subjects: collectSubjects(),
    };
  }

  function buildReview() {
    const inp = gatherInputs();
    const prepDays = Math.max(1, daysBetween(inp.currentDate, inp.examDate));
    const topicCount = inp.subjects.reduce((n, s) => n + s.topics.length, 0);
    const assumptions = [];
    if (!inp.examTime) assumptions.push("No exam time given -- reporting time assumed from college start (or 4h after wake-up).");
    if (!inp.routine.hasCoaching) assumptions.push("No coaching hours -- none blocked out.");
    if (!inp.routine.travelTime) assumptions.push("No travel time given -- assumed 0 minutes.");
    assumptions.push("Meal timings inferred from your wake/sleep window: breakfast 30 min after waking, lunch ~1 PM (shifted if it collides with college/coaching), dinner 2h before sleep.");

    const lines = [
      "Prep window     : " + fmtDate(inp.currentDate) + " -> " + fmtDate(inp.examDate) + "  (" + prepDays + " day" + (prepDays > 1 ? "s" : "") + ")",
      "Exam time       : " + (inp.examTime != null ? fmtHM(inp.examTime) : "not given"),
      "Daily study cap : " + inp.studyHoursCap + " h/day",
      "Wake / Sleep    : " + fmtHM(inp.routine.wake) + " -> " + fmtHM(inp.routine.sleep),
      "College         : " + (inp.routine.hasCollege ? (fmtHM(inp.routine.collegeStart) + "-" + fmtHM(inp.routine.collegeEnd) + " (weekdays)") : "none"),
      "Coaching        : " + (inp.routine.hasCoaching ? (fmtHM(inp.routine.coachingStart) + "-" + fmtHM(inp.routine.coachingEnd)) : "none"),
      "Travel/day      : " + inp.routine.travelTime + " min",
      "Subjects        : " + (inp.subjects.map((s) => s.name).join(", ") || "--"),
      "Topics logged   : " + topicCount,
    ];
    $("#reviewBox").textContent = lines.join("\n");
    $("#assumptionNote").textContent = "Assumptions: " + assumptions.join(" ");
    state.lastInputs = inp;
  }

  /* ---------- GENERATE ---------- */
  $("#plannerForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const inputs = state.lastInputs || gatherInputs();
    if (!currentStepValid(1) || !currentStepValid(2) || !currentStepValid(3)) {
      alert("Some required information is missing -- please check earlier steps.");
      return;
    }
    const plan = generatePlan(inputs);
    state.lastPlan = plan;
    state.lastInputsFull = inputs;
    renderOutput(inputs, plan);
    $("#intake").hidden = true;
    $("#output").hidden = false;
    $("#output").scrollIntoView({ behavior: "smooth", block: "start" });
  });

  $("#editBtn").addEventListener("click", () => {
    $("#output").hidden = true;
    $("#intake").hidden = false;
    goToStep(1);
  });
  $("#printBtn").addEventListener("click", () => window.print());

  /* ---------- RENDER: SUMMARY ---------- */
  function renderOutput(inputs, plan) {
    const totalAvailable = plan.days.reduce((sum) => sum + inputs.studyHoursCap * 60, 0);
    const totalPlanned = plan.days.reduce((sum, d) => sum + d.studyMinutes, 0);

    $("#summaryCards").innerHTML =
      '<div class="s-card"><div class="num">' + plan.prepDays + '</div><div class="lbl">Prep days</div></div>' +
      '<div class="s-card"><div class="num">' + (totalAvailable / 60).toFixed(0) + 'h</div><div class="lbl">Available study hours</div></div>' +
      '<div class="s-card"><div class="num">' + (totalPlanned / 60).toFixed(1) + 'h</div><div class="lbl">Planned focused study</div></div>' +
      '<div class="s-card"><div class="num">' + plan.reservedCount + '</div><div class="lbl">Pure revision days</div></div>' +
      '<div class="s-card"><div class="num">' + (plan.mockEnabled ? "Yes" : "No") + '</div><div class="lbl">Weekly mocks scheduled</div></div>';

    renderDays(plan);
    renderExamDay(inputs, plan);
    renderFinalReport(inputs, plan);
  }

  /* ---------- RENDER: DAY ACCORDION ---------- */
  function renderDays(plan) {
    const wrap = $("#dayAccordion");
    wrap.innerHTML = "";
    plan.days.forEach((day, idx) => {
      const block = document.createElement("div");
      block.className = "day-block" + (idx === 0 ? " is-open" : "");
      const tag = DAYTYPE_TAG[day.dayType] || "Study";

      const rowsHtml = day.rows.map((r, ri) =>
        '<tr class="' + (CAT_CLASS[r.cat] || "cat-routine") + '">' +
          "<td>" + r.time + "</td>" +
          "<td>" + escapeHtml(r.label) + "</td>" +
          '<td><span class="cat-pill">' + (CAT_LABEL[r.cat] || r.cat) + "</span></td>" +
          "<td>" + (r.checkable ? '<input type="checkbox" class="done-check" data-day="' + idx + '" data-row="' + ri + '" data-minutes="' + (r.minutes || 0) + '">' : "") + "</td>" +
        "</tr>"
      ).join("");

      block.innerHTML =
        '<div class="day-block__head">' +
          '<div class="day-block__title">' +
            '<span class="d-num">DAY ' + String(idx + 1).padStart(2, "0") + '</span>' +
            "<h3>" + fmtDate(day.date) + "</h3>" +
          "</div>" +
          '<div class="day-block__meta">' +
            '<span class="d-tag ' + (day.dayType === "revision" ? "tag--revision" : day.dayType === "mock" ? "tag--buffer" : "") + '">' + tag + "</span>" +
            '<svg class="d-chevron" width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
          "</div>" +
        "</div>" +
        '<div class="day-block__body">' +
          '<table class="tt">' +
            "<thead><tr><th>Time</th><th>Activity</th><th>Category</th><th>Done</th></tr></thead>" +
            "<tbody>" + rowsHtml + "</tbody>" +
          "</table>" +
          '<div class="day-progress">' +
            '<div class="bar-wrap"><div class="bar-track"><div class="bar-fill" data-bar="' + idx + '"></div></div></div>' +
            '<span data-progress-label="' + idx + '">0% of today\'s study sessions marked done</span>' +
            '<label>Productivity score <select data-prod="' + idx + '">' +
              Array.from({ length: 10 }, (_, i) => '<option value="' + (i + 1) + '"' + (i + 1 === 7 ? " selected" : "") + ">" + (i + 1) + "</option>").join("") +
            "</select></label>" +
          "</div>" +
        "</div>";

      block.querySelector(".day-block__head").addEventListener("click", () => block.classList.toggle("is-open"));
      wrap.appendChild(block);
    });

    $$(".done-check").forEach((cb) => cb.addEventListener("change", () => updateDayProgress(Number(cb.dataset.day))));
    plan.days.forEach((_, idx) => updateDayProgress(idx));
  }

  function updateDayProgress(dayIdx) {
    const boxes = $$('.done-check[data-day="' + dayIdx + '"]');
    const bar = $('[data-bar="' + dayIdx + '"]');
    const lbl = $('[data-progress-label="' + dayIdx + '"]');
    if (!boxes.length) {
      if (bar) bar.style.width = "0%";
      if (lbl) lbl.textContent = "No checkable sessions today";
      return;
    }
    const totalMin = boxes.reduce((s, b) => s + Number(b.dataset.minutes || 0), 0);
    const doneMin = boxes.filter((b) => b.checked).reduce((s, b) => s + Number(b.dataset.minutes || 0), 0);
    const pct = totalMin ? Math.round((doneMin / totalMin) * 100) : 0;
    bar.style.width = pct + "%";
    lbl.textContent = pct + "% of today's study sessions marked done (" + (doneMin / 60).toFixed(1) + "h / " + (totalMin / 60).toFixed(1) + "h)";
  }

  /* ---------- RENDER: EXAM DAY ---------- */
  function renderExamDay(inputs, plan) {
    const ed = buildExamDayPlan(inputs, plan);
    $("#examDayPlan").innerHTML =
      "<h4>Timeline</h4><ul class=\"timeline\">" +
        ed.items.map((i) => '<li><span class="t-time">' + i.t + "</span><span>" + escapeHtml(i.label) + "</span></li>").join("") +
      "</ul>" +
      "<h4>Documents checklist</h4><ul>" + ed.documents.map((d) => "<li>" + escapeHtml(d) + "</li>").join("") + "</ul>" +
      "<h4>Items to carry</h4><ul>" + ed.carry.map((d) => "<li>" + escapeHtml(d) + "</li>").join("") + "</ul>" +
      "<h4>Time management strategy</h4><ul>" + ed.strategy.map((d) => "<li>" + escapeHtml(d) + "</li>").join("") + "</ul>" +
      "<h4>Stress management</h4><ul>" + ed.stress.map((d) => "<li>" + escapeHtml(d) + "</li>").join("") + "</ul>" +
      "<h4>Final motivation</h4><p><em>" + escapeHtml(ed.motivation) + "</em></p>";
  }

  /* ---------- RENDER: FINAL REPORT ---------- */
  function renderFinalReport(inputs, plan) {
    const coverage = computeCoverage(plan);
    const readiness = computeReadiness(plan, coverage, inputs.routine);
    const revisionDays = plan.days.filter((d) => d.isReserved);
    const mockDays = plan.days.filter((d) => d.dayType === "mock");
    const basicCoverageTopics = coverage.filter((c) => c.status !== "full");
    const sleepHrs = plan.days.length ? plan.days[0].sleepHours : 0;

    const recs = [];
    if (basicCoverageTopics.length) recs.push(basicCoverageTopics.length + " topic(s) are getting only basic/partial coverage in this window -- consider trimming lower-priority topics or adding a study hour/day if possible.");
    if (inputs.routine.travelTime >= 45) recs.push("Your commute is substantial -- use it for audio revision or flashcards instead of passive scrolling.");
    if (inputs.studyHoursCap < 3) recs.push("Your daily study hours are on the lower side for this timeline; protect every planned session closely.");
    if (plan.reservedCount === 0) recs.push("Your prep window is very short -- every day here is effectively a revision day; focus only on weak and hard topics.");
    if (!recs.length) recs.push("Your plan looks well-balanced for the time available -- stay consistent and protect your sleep window.");

    const healthRecs = [
      "Sleep: aiming for " + sleepHrs + "h nightly -- " + (sleepHrs >= 6 ? "meets" : "is below") + " the 6-hour minimum.",
      "Hydrate through the day -- water breaks are built into the schedule, don't skip them.",
      "Keep the daily exercise block even if short -- it measurably helps focus during long study days.",
      "If a session consistently feels too long, split it rather than skipping it entirely.",
    ];

    $("#finalReport").innerHTML =
      '<div class="report-block readiness">' +
        '<div class="ring" style="--pct:' + readiness + '"><span>' + readiness + "</span></div>" +
        "<div><h4 style=\"margin-top:0\">Overall exam readiness</h4>" +
        '<p style="margin:0;color:var(--ink-soft)">Based on topic coverage, weak-topic focus, reserved revision time and sleep adequacy. This reflects the plan\'s design -- it will feel truer the more closely you actually follow it.</p></div>' +
      "</div>" +

      '<div class="report-block"><h4>Topic-wise coverage status</h4>' +
      '<table class="status-table"><thead><tr><th>Subject</th><th>Topic</th><th>Difficulty</th><th>Weak?</th><th>Status</th></tr></thead><tbody>' +
        coverage.map((c) =>
          "<tr><td>" + escapeHtml(c.subject) + "</td><td>" + escapeHtml(c.name) + '</td><td style="text-transform:capitalize">' + c.difficulty + "</td><td>" + (c.weak ? "Yes" : "--") + '</td><td><span class="pill ' + c.status + '">' + (c.status === "full" ? "Full coverage" : c.status === "basic" ? "Basic coverage" : "Partial -- at risk") + "</span></td></tr>"
        ).join("") +
      "</tbody></table></div>" +

      '<div class="report-block"><h4>Revision, mock and buffer schedule</h4>' +
      "<p><strong>Reserved revision-only days</strong> (" + revisionDays.length + "): " + (revisionDays.length ? revisionDays.map((d) => fmtDate(d.date)).join(", ") : "none -- prep window too short to reserve") + "</p>" +
      "<p><strong>Weekly mock tests</strong>: " + (plan.mockEnabled ? (mockDays.length ? mockDays.map((d) => fmtDate(d.date)).join(", ") : "scheduled") : "not applicable -- prep window under a month") + "</p>" +
      "<p><strong>Buffer time</strong>: built into every day as short \"Buffer / Catch-up\" slots wherever the day's blocks don't divide evenly.</p></div>" +

      '<div class="report-block"><h4>Personalized recommendations</h4><ul>' + recs.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") + "</ul></div>" +
      '<div class="report-block"><h4>Health and sleep summary</h4><ul>' + healthRecs.map((r) => "<li>" + escapeHtml(r) + "</li>").join("") + "</ul></div>" +
      '<div class="report-block"><h4>Motivation</h4><p><em>Preparation compounds quietly. Every session on this calendar is a deposit -- the exam is just the withdrawal. Keep showing up for it.</em></p></div>';
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  const cdEl = document.getElementById("currentDate");
  if (cdEl && !cdEl.value) cdEl.value = new Date().toISOString().slice(0, 10);

})();
}