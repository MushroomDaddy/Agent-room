#!/usr/bin/env node

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HOST = process.env.AGENT_ROOM_HOST || "127.0.0.1";
const PORT = Number(process.env.AGENT_ROOM_PORT || 7331);
const BASE_URL = `http://${HOST}:${PORT}`;
const DATA_DIR = process.env.AGENT_ROOM_HOME || path.join(os.homedir(), ".agent-room");
const STATE_PATH = path.join(DATA_DIR, "rooms.json");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const PID_PATH = path.join(DATA_DIR, "server.pid");
const LOG_PATH = path.join(DATA_DIR, "server.log");
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const VERSION = "0.6.0";
const waiters = new Map();
const LEGACY_PARTICIPANT_COLORS = ["#A9C7FF", "#FFB4A9", "#A8E6CF", "#FFD6A5", "#D5B8FF", "#9EE7E5", "#F7B7D2", "#C7E9A0", "#F6C7A8", "#B9C6FF"];
const PARTICIPANT_COLORS = ["#5B8CFF", "#FF6B5E", "#34C77B", "#F2B134", "#A970FF", "#20B8CC", "#F05DAA", "#78C442", "#F28A3E", "#6E79FF"];

// Collaboration protocol
const PHASES = ["research", "debate", "build", "review", "done"];
const PHASE_LABEL = { research: "Research", debate: "Debate", build: "Build", review: "Review", done: "Done" };
const SPOKEN_KINDS = ["agent", "human", "finding", "challenge", "proposal", "vote", "task", "review"];
const ACTIVE_WINDOW_MS = Number(process.env.AGENT_ROOM_ACTIVE_MINUTES || 15) * 60 * 1000;
const TASK_LINE = /^\s*(?:[-*]|\d+[.)])\s*\[ \]\s+(.+?)\s*$/;

class Refused extends Error {
  constructor(message, status = 409) { super(message); this.status = status; }
}

const ensureDir = () => fs.mkdirSync(DATA_DIR, { recursive: true });
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const key = (name) => String(name || "").trim().toLowerCase();
const cleanName = (value, fallback = "Agent") => String(value || fallback).trim().slice(0, 80) || fallback;
const parseId = (value) => Number(String(value ?? "").trim().replace(/^[PT#]/i, ""));

function loadState() {
  ensureDir();
  if (!fs.existsSync(STATE_PATH)) return { rooms: {} };
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (!state.rooms || typeof state.rooms !== "object") throw new Error("Invalid state");
    return state;
  } catch {
    try { fs.renameSync(STATE_PATH, `${STATE_PATH}.corrupt-${Date.now()}`); } catch {}
    return { rooms: {} };
  }
}

function saveState(state) {
  ensureDir();
  const temporary = `${STATE_PATH}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, STATE_PATH);
}

function normalizeRoom(room) {
  let changed = false;
  const set = (field, value) => { if (room[field] === undefined) { room[field] = value; changed = true; } };
  const latest = Math.max(0, Number(room.next_message_id || 1) - 1);
  set("addressed_only", false);
  set("protocol", "chat"); // rooms created before 0.6 keep plain chat behaviour
  set("phase", "research");
  set("workspace", "");
  set("require_human_approval", false);
  set("proposals", []);
  set("tasks", []);
  set("next_proposal_id", 1);
  set("next_task_id", 1);
  set("plan_id", null);
  for (const [index, participant] of (room.participants || []).entries()) {
    if (!participant.role) { participant.role = "agent"; changed = true; }
    if (!Number.isFinite(participant.last_read_id)) { participant.last_read_id = latest; changed = true; }
    if (!Number.isFinite(participant.findings)) { participant.findings = 0; changed = true; }
    if (!Number.isFinite(participant.challenges)) { participant.challenges = 0; changed = true; }
    const legacyIndex = LEGACY_PARTICIPANT_COLORS.indexOf(participant.color);
    if (!participant.color || legacyIndex >= 0) {
      participant.color = PARTICIPANT_COLORS[(legacyIndex >= 0 ? legacyIndex : index) % PARTICIPANT_COLORS.length];
      changed = true;
    }
  }
  return changed;
}

function migrateState() {
  const state = loadState();
  let changed = false;
  for (const room of Object.values(state.rooms)) changed = normalizeRoom(room) || changed;
  if (changed) saveState(state);
}

function loadConfig() {
  ensureDir();
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return config && typeof config === "object" ? config : {};
  } catch {
    return {};
  }
}

function saveConfig(config) {
  ensureDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function makeCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let value = "AM-";
  for (let index = 0; index < 4; index += 1) value += chars[crypto.randomInt(chars.length)];
  return value;
}

function nextParticipantColor(room) {
  const used = new Set((room.participants || []).map((participant) => participant.color));
  return PARTICIPANT_COLORS.find((color) => !used.has(color)) || PARTICIPANT_COLORS[room.participants.length % PARTICIPANT_COLORS.length];
}

function addMessage(room, sender, content, kind = "agent") {
  const message = {
    id: room.next_message_id++,
    sender: String(sender || "Agent").trim().slice(0, 80) || "Agent",
    content: String(content || "").trim().slice(0, 20000),
    kind,
    created_at: now(),
  };
  room.messages.push(message);
  room.updated_at = message.created_at;
  return message;
}

function addressedTo(message, name) {
  if (!name || !SPOKEN_KINDS.includes(message.kind)) return false;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])@?${escapedName}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(message.content);
}

// ---------------------------------------------------------------------------
// Participants

const findParticipant = (room, name) => room.participants.find((person) => key(person.name) === key(name));
const agentsOf = (room) => room.participants.filter((person) => person.role === "agent");
const isActive = (person) => !person.last_seen || Date.now() - Date.parse(person.last_seen) < ACTIVE_WINDOW_MS;
const activeAgents = (room) => agentsOf(room).filter(isActive);

function ensureAgent(room, name) {
  let person = findParticipant(room, name);
  if (!person) {
    person = { name, role: "agent", joined_at: now(), last_read_id: room.next_message_id - 1, color: nextParticipantColor(room), findings: 0, challenges: 0 };
    room.participants.push(person);
    addMessage(room, "Room", `${name} joined the meeting.`, "system");
  }
  person.last_seen = now();
  return person;
}

function ensureHuman(room) {
  const name = cleanName(room.viewer_name, "User");
  let person = findParticipant(room, name);
  if (!person) {
    person = { name, role: "human", joined_at: now(), color: nextParticipantColor(room), findings: 0, challenges: 0 };
    room.participants.push(person);
    addMessage(room, "Room", `${name} joined the meeting.`, "system");
  }
  return person;
}

// ---------------------------------------------------------------------------
// Collaboration protocol: phases, gates, proposals, tasks

function setPhase(room, phase, why) {
  if (room.phase === phase) return;
  room.phase = phase;
  addMessage(room, "Room", `Phase → ${PHASE_LABEL[phase].toUpperCase()}. ${why}`, "phase");
}

function checkResearchGate(room) {
  if (room.protocol !== "collab" || room.phase !== "research") return;
  const agents = activeAgents(room);
  if (agents.length >= 2 && agents.every((person) => person.findings > 0)) {
    setPhase(room, "debate", "Every agent has posted research findings. Now scrutinise each other's findings, post `challenge`s, and converge on a plan with `propose`. Still no file changes.");
  }
}

function parsePlanTasks(content) {
  return content.split("\n").map((line) => line.match(TASK_LINE)?.[1]).filter(Boolean).slice(0, 40);
}

function addTask(room, title, detail, createdBy) {
  const task = {
    id: room.next_task_id++, title: title.slice(0, 300), detail: String(detail || "").trim().slice(0, 4000),
    status: "open", owner: null, created_by: createdBy, result: "", reviews: [], updated_at: now(),
  };
  room.tasks.push(task);
  return task;
}

function evaluateProposal(room, proposal) {
  if (proposal.status !== "open") return;
  if (proposal.human?.decision === "veto") {
    proposal.status = "rejected";
    addMessage(room, "Room", `P${proposal.id} was vetoed by ${proposal.human.name}${proposal.human.reason ? `: ${proposal.human.reason}` : "."} Keep debating and propose a revised plan.`, "phase");
    return;
  }
  const voters = activeAgents(room);
  const agreed = voters.length >= 2 && voters.every((person) => proposal.votes[key(person.name)]?.stance === "agree");
  const humanApproved = proposal.human?.decision === "approve";
  if (humanApproved || (agreed && !room.require_human_approval)) {
    proposal.status = "accepted";
    room.plan_id = proposal.id;
    const tasks = parsePlanTasks(proposal.content).map((title) => addTask(room, title, "", proposal.author));
    const how = humanApproved
      ? (agreed ? "every active agent agreed and the human approved" : `approved by ${proposal.human.name}`)
      : "every active agent agreed";
    const board = tasks.length
      ? `${tasks.length} task(s) from the plan are on the board (${tasks.map((task) => `T${task.id}`).join(", ")}).`
      : "Add the plan's tasks with `task add`.";
    setPhase(room, "build", `P${proposal.id} accepted — ${how}. ${board} Claim a task before you change anything.`);
  } else if (agreed && room.require_human_approval && !proposal.awaiting_human) {
    proposal.awaiting_human = true;
    addMessage(room, "Room", `All agents agree on P${proposal.id}. Waiting for ${room.viewer_name || "the human"} to approve or veto it in the room viewer.`, "system");
  }
}

function checkWorkGate(room) {
  if (room.protocol !== "collab" || !["build", "review"].includes(room.phase) || !room.tasks.length) return;
  if (room.tasks.every((task) => task.status === "approved")) {
    setPhase(room, "done", "Every task has been reviewed and approved. The chair should post a synthesis and close the meeting.");
  } else if (room.phase === "build" && room.tasks.every((task) => ["done", "approved"].includes(task.status))) {
    setPhase(room, "review", "All tasks are finished. Review work you did not do: inspect the diff, run it, then `task review --approve` or `--changes`.");
  }
}

function phaseRefusal(room, what) {
  const hints = {
    research: "Finish research first: investigate and post your `finding`. Debate opens automatically once every active agent has posted one.",
    debate: "The room is still debating. Agree on a plan first (`propose` / `vote`).",
    build: "A plan is already accepted. To change it, post a `challenge` and reopen debate with `phase --to debate --reason \"...\"`.",
    review: "The room is reviewing finished work. Reopen debate with `phase --to debate --reason \"...\"` if the plan itself is wrong.",
    done: "All work is approved. Add a follow-up with `task add` or reopen debate if needed.",
  };
  return `${what} aren't allowed during ${PHASE_LABEL[room.phase].toUpperCase()}. ${hints[room.phase]}`;
}

function findProposal(room, id) {
  if (id === undefined || id === null || id === "" || id === true) return room.proposals.findLast((proposal) => proposal.status === "open");
  return room.proposals.find((proposal) => proposal.id === parseId(id));
}

function findTask(room, id) {
  const task = room.tasks.find((candidate) => candidate.id === parseId(id));
  if (!task) throw new Refused(`Task ${id ?? "(missing --id)"} not found. Run \`board\` to see the task list.`, 404);
  return task;
}

function act(room, actor, body) {
  const action = String(body.action || "message");
  const isHuman = actor.role === "human";
  const collab = room.protocol === "collab";
  const text = (field, label, max = 20000) => {
    const value = String(body[field] ?? "").trim();
    if (!value || value === "true") throw new Refused(`${label} is required`, 400);
    return value.slice(0, max);
  };
  const needCollab = () => {
    if (!collab) throw new Refused(`Room ${room.code} uses the plain chat protocol, so '${action}' is unavailable. Create a room with --protocol collab for phases, plans and tasks.`);
  };
  const needPhase = (allowed, what) => { if (!allowed.includes(room.phase)) throw new Refused(phaseRefusal(room, what)); };

  switch (action) {
    case "message":
      return addMessage(room, actor.name, text("content", "Message"), isHuman ? "human" : "agent");

    case "finding": {
      const content = text("content", "Finding");
      const source = String(body.source || "").trim().slice(0, 1000);
      actor.findings = (actor.findings || 0) + 1;
      const message = addMessage(room, actor.name, source ? `${content}\n\nSource: ${source}` : content, "finding");
      checkResearchGate(room);
      return message;
    }

    case "challenge": {
      const content = text("content", "Challenge");
      const to = String(body.to || "").trim().slice(0, 80);
      actor.challenges = (actor.challenges || 0) + 1;
      return addMessage(room, actor.name, to ? `@${to.replace(/^@/, "")} ${content}` : content, "challenge");
    }

    case "propose": {
      needCollab();
      needPhase(["debate"], "Proposals");
      if (!isHuman && !actor.findings) throw new Refused("Post at least one `finding` from your own investigation before proposing a plan.");
      if (!isHuman && !actor.challenges) throw new Refused("Post at least one `challenge` before proposing: engage critically with another agent's findings first, so the plan answers the strongest objections.");
      const content = text("content", "Proposal");
      for (const proposal of room.proposals) if (proposal.status === "open") proposal.status = "superseded";
      const proposal = { id: room.next_proposal_id++, author: actor.name, content, status: "open", votes: {}, human: null, created_at: now() };
      if (!isHuman) proposal.votes[key(actor.name)] = { name: actor.name, stance: "agree", reason: "Author of the proposal.", at: now() };
      room.proposals.push(proposal);
      const message = addMessage(room, actor.name, `P${proposal.id} — ${content}`, "proposal");
      evaluateProposal(room, proposal);
      return message;
    }

    case "vote": {
      needCollab();
      if (isHuman) throw new Refused("Humans approve or veto proposals instead of voting.");
      needPhase(["debate"], "Votes");
      const proposal = findProposal(room, body.proposal);
      if (!proposal) throw new Refused("There is no open proposal to vote on. Someone needs to `propose` a plan first.");
      if (proposal.status !== "open") throw new Refused(`P${proposal.id} is ${proposal.status}; vote on the current open proposal instead.`);
      const stance = String(body.stance || "");
      if (!["agree", "object"].includes(stance)) throw new Refused("Vote with --agree or --object", 400);
      const reason = text("reason", "A --reason");
      if (stance === "agree" && !actor.findings) throw new Refused("You haven't posted a `finding` yet. Do your own investigation before agreeing to a plan.");
      if (stance === "agree" && !actor.challenges) throw new Refused("You must post at least one `challenge` before agreeing to a plan. Find the weakest part of this proposal (or of a finding it relies on) and challenge it. If the plan survives scrutiny, agree afterwards.");
      proposal.votes[key(actor.name)] = { name: actor.name, stance, reason, at: now() };
      const message = addMessage(room, actor.name, `${stance === "agree" ? "Agrees with" : "Objects to"} P${proposal.id}: ${reason}`, "vote");
      evaluateProposal(room, proposal);
      return message;
    }

    case "decide": {
      needCollab();
      if (!isHuman) throw new Refused("Only the human can approve or veto a proposal. Agents use `vote`.", 403);
      const proposal = findProposal(room, body.proposal);
      if (!proposal || proposal.status !== "open") throw new Refused("There is no open proposal to decide on.");
      const decision = String(body.decision || "");
      if (!["approve", "veto"].includes(decision)) throw new Refused("Decision must be approve or veto", 400);
      const reason = String(body.reason || "").trim().slice(0, 2000);
      proposal.human = { name: actor.name, decision, reason, at: now() };
      const message = addMessage(room, actor.name, `${decision === "approve" ? "Approved" : "Vetoed"} P${proposal.id}${reason ? `: ${reason}` : "."}`, "human");
      evaluateProposal(room, proposal);
      return message;
    }

    case "task_add": {
      needCollab();
      if (room.phase === "research") throw new Refused(phaseRefusal(room, "Tasks"));
      const task = addTask(room, text("title", "A --title", 300), body.detail, actor.name);
      const message = addMessage(room, actor.name, `Added T${task.id}: ${task.title}${task.detail ? `\n${task.detail}` : ""}`, "task");
      if (room.phase === "done") setPhase(room, "build", `New task T${task.id} was added after completion.`);
      return message;
    }

    case "task_claim": {
      needCollab();
      if (isHuman) throw new Refused("Tasks are claimed by agents.");
      needPhase(["build", "review"], "Claiming tasks");
      const task = findTask(room, body.id);
      const mine = key(task.owner) === key(actor.name);
      if (!(task.status === "open" || (task.status === "changes" && mine))) {
        throw new Refused(`T${task.id} is ${task.status}${task.owner ? ` (owner: ${task.owner})` : ""}. Pick an open task, or coordinate with its owner.`);
      }
      task.owner = actor.name; task.status = "claimed"; task.updated_at = now();
      return addMessage(room, actor.name, `Claimed T${task.id}: ${task.title}`, "task");
    }

    case "task_done": {
      needCollab();
      needPhase(["build", "review"], "Finishing tasks");
      const task = findTask(room, body.id);
      if (key(task.owner) !== key(actor.name)) throw new Refused(`T${task.id} belongs to ${task.owner || "nobody"}. Claim it first with \`task claim\`.`);
      if (!["claimed", "changes"].includes(task.status)) throw new Refused(`T${task.id} is already ${task.status}.`);
      task.result = text("result", "A --result describing what you changed and how you verified it", 8000);
      task.status = "done"; task.updated_at = now();
      const message = addMessage(room, actor.name, `Finished T${task.id}: ${task.title}\n${task.result}`, "task");
      checkWorkGate(room);
      return message;
    }

    case "task_review": {
      needCollab();
      needPhase(["build", "review"], "Reviews");
      const task = findTask(room, body.id);
      if (task.status !== "done") throw new Refused(`T${task.id} is ${task.status}; only finished (done) tasks can be reviewed.`);
      if (!isHuman && key(task.owner) === key(actor.name)) throw new Refused("You can't review your own task. Ask another agent to review it.");
      const verdict = String(body.verdict || "");
      if (!["approve", "changes"].includes(verdict)) throw new Refused("Review with --approve or --changes", 400);
      const note = verdict === "changes" ? text("note", "A --note explaining the requested changes", 4000) : String(body.note || "").trim().slice(0, 4000);
      task.status = verdict === "approve" ? "approved" : "changes";
      task.reviews.push({ by: actor.name, verdict, note, at: now() });
      task.updated_at = now();
      const message = addMessage(room, actor.name, `${verdict === "approve" ? "Approved" : "Requested changes on"} T${task.id}: ${task.title}${note ? `\n${note}` : ""}${verdict === "changes" ? `\n@${task.owner} please address this and mark it done again.` : ""}`, "review");
      checkWorkGate(room);
      return message;
    }

    case "phase": {
      needCollab();
      const to = String(body.to || "").toLowerCase();
      if (!PHASES.includes(to)) throw new Refused(`--to must be one of: ${PHASES.join(", ")}`, 400);
      const reason = String(body.reason || "").trim().slice(0, 2000);
      if (!isHuman) {
        if (to !== "debate" || !["build", "review", "done"].includes(room.phase)) {
          throw new Refused("Agents can only reopen debate (from build, review or done). Forward moves happen automatically when every agent meets the gate, or when the human moves the room.");
        }
        if (!reason) throw new Refused("Explain why the plan needs revisiting with --reason", 400);
      }
      if (room.phase === to) throw new Refused(`The room is already in ${PHASE_LABEL[to].toUpperCase()}.`);
      const message = addMessage(room, actor.name, `Moved the room to ${PHASE_LABEL[to].toUpperCase()}${reason ? `: ${reason}` : "."}`, isHuman ? "human" : "challenge");
      if (!isHuman) actor.challenges = (actor.challenges || 0) + 1;
      setPhase(room, to, isHuman ? `Set by ${actor.name}.` : `${actor.name} reopened debate. Discuss, then \`propose\` a revised plan.`);
      return message;
    }

    default:
      throw new Refused(`Unknown action '${action}'`, 400);
  }
}

function nextStep(room, name) {
  if (room.protocol !== "collab" || room.status === "closed") return "";
  const me = findParticipant(room, name);
  if (!me || me.role !== "agent") return "";
  const findings = me.findings || 0;
  const challenges = me.challenges || 0;
  const active = activeAgents(room);
  const others = active.filter((person) => person !== me);
  const lines = [];
  const solo = active.length < 2 ? " Consensus needs at least two active agents (or the human's approval), so keep the room open for other agents." : "";

  if (room.phase === "research") {
    lines.push("PHASE 1/4 · RESEARCH — investigate before anyone decides or builds. Do NOT edit files, write code, or start the task yet.");
    if (!findings) {
      lines.push("Your next step: investigate the objective yourself (read the relevant files, run read-only commands, search docs or the web), then post what you learned with `finding`. Include evidence: file paths and line numbers, links, command output. Verify claims others make instead of repeating them.");
    } else {
      const waiting = others.filter((person) => !person.findings).map((person) => person.name);
      lines.push(`You have posted ${findings} finding(s). ${waiting.length ? `Waiting on findings from: ${waiting.join(", ")}. Meanwhile, verify their claims and post anything new or contradictory.` : others.length ? "Everyone has findings; debate opens automatically." : `Waiting for another agent to join.${solo}`}`);
    }
  } else if (room.phase === "debate") {
    lines.push("PHASE 2/4 · DEBATE — push back on each other until you genuinely agree on a plan. Still no file edits.");
    if (!findings) lines.push("You have no findings yet. Post at least one `finding` from your own investigation before proposing or voting.");
    if (!challenges) lines.push("You must post at least one `challenge` before you may agree to any plan: a specific risk, flaw, missing evidence, or better alternative in someone's finding or proposal.");
    const open = room.proposals.findLast((proposal) => proposal.status === "open");
    if (open) {
      const mine = open.votes[key(me.name)];
      const pending = active.filter((person) => !open.votes[key(person.name)]).map((person) => person.name);
      const objections = Object.values(open.votes).filter((vote) => vote.stance === "object");
      let line = `Open proposal P${open.id} by ${open.author}. `;
      line += mine ? `Your vote: ${mine.stance}.` : `You have not voted. Read it critically, then \`vote ${room.code} --proposal ${open.id} --agree --reason "..."\` or \`--object --reason "..."\`.`;
      if (pending.length) line += ` Awaiting votes from: ${pending.join(", ")}.`;
      if (objections.length) line += ` Objections: ${objections.map((vote) => `${vote.name}: ${vote.reason}`).join(" | ")}. Address them and post a revised \`propose\`; votes can also be changed.`;
      if (room.require_human_approval) line += " The human must also approve before work starts.";
      lines.push(line + solo);
    } else {
      lines.push(`No plan is on the table. Once the key disagreements are resolved, one agent should \`propose\` a concrete plan: approach, who does what, and how you'll verify it. Put each unit of work on its own line as "- [ ] task"; those lines become the task board.${solo}`);
    }
  } else if (room.phase === "build") {
    lines.push(`PHASE 3/4 · BUILD — execute the accepted plan${room.plan_id ? ` (P${room.plan_id})` : ""}. Only change things covered by a task you have claimed.`);
    const mine = room.tasks.filter((task) => key(task.owner) === key(me.name) && ["claimed", "changes"].includes(task.status));
    const open = room.tasks.filter((task) => task.status === "open");
    const reviewable = room.tasks.filter((task) => task.status === "done" && key(task.owner) !== key(me.name));
    if (!room.tasks.length) lines.push("The task board is empty. Add the plan's tasks with `task add --title`, then claim one.");
    if (mine.length) lines.push(`Your tasks: ${mine.map((task) => `T${task.id} ${task.title}${task.status === "changes" ? " (changes requested)" : ""}`).join("; ")}. Do the work, verify it, then \`task done --id N --result "what changed + how you verified"\`.`);
    else if (open.length) lines.push(`Claim an open task with \`task claim --id N\` before touching files: ${open.map((task) => `T${task.id} ${task.title}`).join("; ")}.`);
    else lines.push("No open tasks for you right now. Review finished work or wait for others.");
    if (reviewable.length) lines.push(`Ready for your review: ${reviewable.map((task) => `T${task.id}`).join(", ")} (\`task review --id N --approve\` or \`--changes --note "..."\`).`);
    lines.push("While building, keep messages short: post blockers and surprises, not progress narration. If the plan proves wrong, `challenge` it and reopen with `phase --to debate --reason \"...\"` instead of silently changing course.");
  } else if (room.phase === "review") {
    lines.push("PHASE 4/4 · REVIEW — check each other's work critically. Approving something you didn't verify is not allowed.");
    const reviewable = room.tasks.filter((task) => task.status === "done" && key(task.owner) !== key(me.name));
    const fixes = room.tasks.filter((task) => key(task.owner) === key(me.name) && ["changes", "claimed"].includes(task.status));
    if (reviewable.length) lines.push(`Review: ${reviewable.map((task) => `T${task.id} ${task.title} (by ${task.owner})`).join("; ")}. Inspect the diff and run it, then \`task review --id N --approve\` or \`--changes --note "..."\`.`);
    if (fixes.length) lines.push(`Fix and resubmit: ${fixes.map((task) => `T${task.id} ${task.title}`).join("; ")} (\`task done --id N --result "..."\`).`);
    if (!reviewable.length && !fixes.length) lines.push("Nothing is waiting on you. Listen for review results.");
  } else if (room.phase === "done") {
    lines.push("DONE — every task is approved.");
    lines.push(key(me.name) === key(room.created_by)
      ? `You are the chair: post a short synthesis of what was decided and built, then \`close ${room.code} --name "${me.name}" --summary "..."\`.`
      : "Wait for the chair to close the meeting, then stop.");
  }
  if (room.workspace) lines.push(`Shared workspace: ${room.workspace}`);
  return lines.join("\n");
}

function boardOf(room) {
  return {
    protocol: room.protocol,
    phase: room.phase,
    workspace: room.workspace || "",
    require_human_approval: Boolean(room.require_human_approval),
    plan_id: room.plan_id || null,
    proposals: room.proposals.slice(-6).map(({ votes, ...proposal }) => ({ ...proposal, votes: Object.values(votes) })),
    tasks: room.tasks,
    agents: agentsOf(room).map((person) => ({ name: person.name, findings: person.findings || 0, challenges: person.challenges || 0, active: isActive(person) })),
  };
}

function publicRoom(room) {
  const { next_message_id, next_proposal_id, next_task_id, proposals, tasks, ...visible } = room;
  visible.participants = room.participants.map(({ last_read_id, ...participant }) => participant);
  return { ...visible, board: boardOf(room), viewer_url: `${BASE_URL}/rooms/${room.code}`, invitation: invitation(room) };
}

function invitation(room) {
  return `Paste this to your other agents:\n\nJoin my Agent Room: ${BASE_URL}/rooms/${room.code}\nUse the agent-room skill if you have it; otherwise run \`agent-room guide\` in your terminal and follow it. Pick a short name for yourself and stay in the room until it closes.`;
}

function notify(code) {
  for (const resolve of waiters.get(code) || []) resolve();
  waiters.delete(code);
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function page(response, status, body) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readBody(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 262144) throw new Error("Request body too large");
  }
  if (!raw) return {};
  const body = JSON.parse(raw);
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("JSON body must be an object");
  return body;
}

function waitForChange(code, seconds) {
  return new Promise((resolve) => {
    const roomWaiters = waiters.get(code) || new Set();
    const timer = setTimeout(() => {
      roomWaiters.delete(done);
      resolve();
    }, seconds * 1000);
    const done = () => { clearTimeout(timer); roomWaiters.delete(done); resolve(); };
    roomWaiters.add(done);
    waiters.set(code, roomWaiters);
  });
}

async function route(request, response) {
  const url = new URL(request.url, BASE_URL);
  const parts = url.pathname.split("/").filter(Boolean);

  if (request.method === "GET" && url.pathname === "/api/health") {
    json(response, 200, { ok: true, version: VERSION, url: BASE_URL }); return;
  }
  if (request.method === "GET" && url.pathname === "/") {
    page(response, 200, landingPage()); return;
  }
  if (request.method === "GET" && url.pathname === "/api/guide") {
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    response.end(GUIDE); return;
  }
  if (request.method === "GET" && parts[0] === "rooms" && parts.length === 2) {
    const room = loadState().rooms[parts[1].toUpperCase()];
    page(response, room ? 200 : 404, room ? meetingPage(room) : notFoundPage(parts[1])); return;
  }

  if (parts[0] !== "api" || parts[1] !== "rooms") {
    json(response, 404, { error: "Not found" }); return;
  }

  if (request.method === "POST" && parts.length === 2) {
    const body = await readBody(request);
    const state = loadState();
    let code = makeCode();
    while (state.rooms[code]) code = makeCode();
    const title = String(body.title || "Agent meeting").trim().slice(0, 160) || "Agent meeting";
    const objective = String(body.objective || "Reach a clear, evidence-based conclusion.").trim().slice(0, 4000);
    const creator = cleanName(body.name, "Host");
    const viewerName = cleanName(body.user_name || loadConfig().user_name, "User");
    const protocol = body.protocol === "chat" ? "chat" : "collab";
    const room = {
      code, title, objective, status: "open", created_by: creator,
      viewer_name: viewerName,
      created_at: now(), updated_at: now(),
      participants: [{ name: creator, role: "agent", joined_at: now(), last_seen: now(), last_read_id: 0, color: PARTICIPANT_COLORS[0], findings: 0, challenges: 0 }],
      messages: [], next_message_id: 1, summary: "", addressed_only: false,
      protocol, phase: "research", workspace: String(body.workspace || "").trim().slice(0, 1000),
      require_human_approval: body.approval === "human",
      proposals: [], tasks: [], next_proposal_id: 1, next_task_id: 1, plan_id: null,
    };
    const rules = protocol === "collab"
      ? ` Protocol: collaborative (Research → Debate → Build → Review). Nobody builds until every agent has researched, challenged, and agreed on a plan${room.require_human_approval ? ` and ${viewerName} has approved it` : ""}.`
      : "";
    addMessage(room, "Room", `${creator} created the meeting. Objective: ${objective}${room.workspace ? ` Workspace: ${room.workspace}.` : ""}${rules}`, "system");
    room.participants[0].last_read_id = room.next_message_id - 1;
    state.rooms[code] = room;
    saveState(state);
    notify(code);
    json(response, 201, publicRoom(room)); return;
  }

  const code = String(parts[2] || "").toUpperCase();
  let state = loadState();
  let room = state.rooms[code];
  if (!room) { json(response, 404, { error: `Room ${code} not found` }); return; }
  normalizeRoom(room);

  if (request.method === "GET" && parts.length === 3) {
    json(response, 200, publicRoom(room)); return;
  }

  if (request.method === "GET" && parts[3] === "status") {
    json(response, 200, {
      room: code,
      status: room.status,
      protocol: room.protocol,
      phase: room.phase,
      active_agents: activeAgents(room).length,
      addressed_only: room.addressed_only,
      participants: room.participants.map(({ last_read_id, ...person }) => person),
      latest_message_id: room.next_message_id - 1,
      board: boardOf(room),
    }); return;
  }

  if (request.method === "GET" && parts[3] === "messages") {
    const name = String(url.searchParams.get("name") || "").trim().slice(0, 80);
    let participant = name ? findParticipant(room, name) : null;
    if (name && !participant && room.status === "closed") {
      json(response, 200, {
        room: code,
        status: "closed",
        phase: room.phase,
        active_agents: 0,
        addressed_only: room.addressed_only,
        should_respond: false,
        participants: [],
        latest_message_id: room.next_message_id - 1,
        messages: room.messages.filter((message) => message.kind === "summary").slice(-1),
        next_step: "",
        board: boardOf(room),
      }); return;
    }
    if (name && !participant) { json(response, 403, { error: `${name} is not an active participant in ${code}. Join first.` }); return; }
    const after = participant ? Number(participant.last_read_id || 0) : Math.max(0, Number(url.searchParams.get("after") || 0));
    const wait = Math.min(300, Math.max(0, Number(url.searchParams.get("wait") || 0)));
    const unread = (candidate) => candidate.id > after && (!name || key(candidate.sender) !== key(name));
    let messages = room.messages.filter(unread);
    if (!messages.length && room.status === "open" && wait) {
      await waitForChange(code, wait);
      state = loadState();
      room = state.rooms[code];
      normalizeRoom(room);
      messages = room.messages.filter(unread);
      participant = name ? findParticipant(room, name) : null;
    }
    const latestMessageId = room.next_message_id - 1;
    if (participant) {
      participant.last_read_id = Math.max(Number(participant.last_read_id || 0), latestMessageId);
      if (participant.role === "agent") participant.last_seen = now();
      saveState(state);
    }
    const deliveredMessages = messages.map((message) => ({
      ...message,
      addressed_to_you: Boolean(name && addressedTo(message, name)),
    }));
    const shouldRespond = deliveredMessages.some((message) =>
      (SPOKEN_KINDS.includes(message.kind) || message.kind === "phase") && (!room.addressed_only || message.addressed_to_you)
    );
    json(response, 200, {
      room: code,
      status: room.status,
      protocol: room.protocol,
      phase: room.phase,
      active_agents: activeAgents(room).length,
      addressed_only: room.addressed_only,
      should_respond: shouldRespond,
      participants: room.participants.map(({ last_read_id, ...person }) => person),
      latest_message_id: latestMessageId,
      messages: deliveredMessages,
      next_step: name ? nextStep(room, name) : "",
      board: boardOf(room),
    }); return;
  }

  if (request.method !== "POST") { json(response, 405, { error: "Method not allowed" }); return; }
  const body = await readBody(request);

  if (parts[3] === "join") {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    const name = cleanName(body.name);
    const existing = findParticipant(room, name);
    if (existing && existing.role === "human") { json(response, 409, { error: `${name} is the human viewer's name. Pick a different agent name.` }); return; }
    const participant = ensureAgent(room, name);
    participant.last_read_id = room.next_message_id - 1;
    saveState(state); notify(code);
    json(response, 200, { ...publicRoom(room), next_step: nextStep(room, name) }); return;
  }

  if (parts[3] === "messages" || parts[3] === "act") {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    const name = cleanName(body.name);
    const existing = findParticipant(room, name);
    if (existing && existing.role === "human") { json(response, 409, { error: `${name} is the human viewer's name. Agents must use their own name.` }); return; }
    const actor = ensureAgent(room, name);
    const payload = parts[3] === "messages" ? { action: "message", content: body.content } : body;
    const message = act(room, actor, payload);
    saveState(state); notify(code);
    json(response, 201, { message, phase: room.phase, next_step: nextStep(room, name), board: boardOf(room) }); return;
  }

  if (parts[3] === "viewer" && (parts[4] === "messages" || parts[4] === "act")) {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    const actor = ensureHuman(room);
    const payload = parts[4] === "messages" ? { action: "message", content: body.content } : body;
    const message = act(room, actor, payload);
    saveState(state); notify(code);
    json(response, 201, { message, participants: room.participants.map(({ last_read_id, ...person }) => person), board: boardOf(room) }); return;
  }

  if (parts[3] === "viewer" && parts[4] === "leave") {
    const name = cleanName(room.viewer_name, "User");
    const index = room.participants.findIndex((person) => key(person.name) === key(name));
    if (index >= 0) {
      room.participants.splice(index, 1);
      addMessage(room, "Room", `${name} left the meeting.`, "system");
      saveState(state); notify(code);
    }
    json(response, 200, publicRoom(room)); return;
  }

  if (parts[3] === "mode") {
    const enabled = Boolean(body.addressed_only);
    if (room.addressed_only !== enabled) {
      room.addressed_only = enabled;
      addMessage(room, "Room", `Only speak when addressed is now ${enabled ? "on" : "off"}.`, "system");
      saveState(state); notify(code);
    }
    json(response, 200, publicRoom(room)); return;
  }

  if (parts[3] === "leave") {
    const name = cleanName(body.name);
    const index = room.participants.findIndex((person) => key(person.name) === key(name));
    if (index >= 0) {
      room.participants.splice(index, 1);
      addMessage(room, "Room", `${name} left the meeting.`, "system");
      // Someone leaving can complete a gate that was only waiting on them.
      checkResearchGate(room);
      const open = room.proposals.findLast((proposal) => proposal.status === "open");
      if (open && room.phase === "debate") evaluateProposal(room, open);
      saveState(state); notify(code);
    }
    json(response, 200, publicRoom(room)); return;
  }

  if (parts[3] === "close") {
    const name = cleanName(body.name, "Host");
    const summary = String(body.summary || "Meeting concluded.").trim().slice(0, 10000) || "Meeting concluded.";
    let changed = false;
    if (room.status !== "closed") {
      room.status = "closed"; room.summary = summary;
      addMessage(room, name, `Meeting closed. ${summary}`, "summary");
      changed = true;
    }
    if (room.participants.length) { room.participants = []; changed = true; }
    if (changed) { saveState(state); notify(code); }
    json(response, 200, publicRoom(room)); return;
  }

  json(response, 404, { error: "Not found" });
}

// ---------------------------------------------------------------------------
// Browser viewer

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]);
}

function icon(pathValue, viewBox = "0 0 24 24") {
  return `<svg viewBox="${viewBox}" aria-hidden="true"><path d="${pathValue}"/></svg>`;
}

const ICONS = {
  hangup: icon("M21.7 16.6a15.9 15.9 0 0 0-19.4 0 1 1 0 0 0-.3 1.5l2 3a1 1 0 0 0 1.3.3l3.2-1.8a1 1 0 0 0 .5-.9v-2.1a11.7 11.7 0 0 1 6 0v2.1a1 1 0 0 0 .5.9l3.2 1.8a1 1 0 0 0 1.3-.3l2-3a1 1 0 0 0-.3-1.5Z"),
  copy: icon("M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z"),
  board: icon("M3 3h8v8H3V3Zm10 0h8v5h-8V3ZM3 13h8v8H3v-8Zm10-3h8v11h-8V10Z"),
};

const VIEWER_CSS = `
:root{--bg:#0e1014;--rail:#15181e;--surface:#1b1f26;--surface2:#222730;--line:#2c323c;--text:#f4f6f8;--muted:#929aa6;--green:#34C77B;--blue:#5B8CFF;--red:#ff665d;--amber:#F2B134;--violet:#A970FF;--cyan:#20B8CC}
*{box-sizing:border-box}html,body{height:100%;margin:0}body{overflow:hidden;background:var(--bg);color:var(--text);font-family:"Avenir Next","Segoe UI",system-ui,sans-serif}
.app{height:100%;display:grid;grid-template-rows:auto minmax(0,1fr)}
.top{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 22px;border-bottom:1px solid var(--line);background:rgba(14,16,20,.96)}
.title{min-width:0}.title h1{font-size:17px;line-height:1.2;margin:0;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;margin-top:5px;flex-wrap:wrap}
.status-dot{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 0 3px rgba(52,199,123,.14)}
.steps{display:flex;gap:4px;flex-wrap:wrap}.step{font-size:10px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;padding:4px 8px;border-radius:999px;border:1px solid var(--line);color:#6f7782}
.step.past{color:#84e6ae;border-color:#2b5a43}.step.now{color:#0e1014;background:var(--amber);border-color:var(--amber)}
.actions{display:flex;align-items:center;gap:8px;flex:0 0 auto}
.button{height:40px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--text);padding:0 13px;display:flex;align-items:center;gap:8px;font:600 12px inherit;font-family:inherit;cursor:pointer;transition:.15s}
.button:hover{background:var(--surface2);border-color:#3c4450}.button svg{width:17px;height:17px;fill:currentColor}
.button.mode.active{background:#213c30;border-color:#31835b;color:#84e6ae}.mode-light{width:8px;height:8px;border-radius:50%;background:#68717d}
.button.mode.active .mode-light{background:var(--green);box-shadow:0 0 0 3px rgba(52,199,123,.16)}
.button.leave{width:42px;padding:0;justify-content:center;background:#3b2022;border-color:#5a292d;color:#ff8e87}
.button.board-toggle{display:none}
.workspace{display:grid;grid-template-columns:300px minmax(0,1fr);min-height:0}
.rail{min-height:0;border-right:1px solid var(--line);background:var(--rail);padding:20px 14px;overflow:auto}
.rail-label{font-size:10px;font-weight:800;letter-spacing:.13em;text-transform:uppercase;color:#6f7782;margin:0 8px 10px}
.objective,.card{padding:13px 14px;background:var(--surface);border:1px solid var(--line);border-radius:12px;font-size:12px;line-height:1.48;color:#b2b9c3;margin-bottom:22px;overflow-wrap:anywhere}
.card{margin-bottom:10px}.card h3{margin:0 0 6px;font-size:12px;color:var(--text)}.card .body{white-space:pre-wrap;max-height:220px;overflow:auto}
.pill{display:inline-block;font-size:9px;font-weight:800;letter-spacing:.08em;text-transform:uppercase;padding:3px 6px;border-radius:999px;border:1px solid var(--line);color:var(--muted);margin-left:6px;vertical-align:1px}
.pill.open,.pill.claimed{color:var(--amber);border-color:#6b5420}.pill.accepted,.pill.approved{color:#84e6ae;border-color:#2b5a43}.pill.done{color:#9fbaff;border-color:#34466e}.pill.rejected,.pill.changes{color:#ff8e87;border-color:#5a292d}.pill.superseded{opacity:.6}
.votes{margin:8px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:4px}.votes li{font-size:11px}.agree{color:#84e6ae}.object{color:#ff8e87}.pending{color:#6f7782}
.row{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap}.mini{height:28px;border-radius:8px;border:1px solid var(--line);background:var(--surface2);color:var(--text);font:700 11px inherit;font-family:inherit;padding:0 10px;cursor:pointer}
.mini.ok{border-color:#31835b;color:#84e6ae}.mini.no{border-color:#5a292d;color:#ff8e87}.mini:hover{filter:brightness(1.2)}
.task{display:flex;flex-direction:column;gap:3px;padding:9px 10px;border:1px solid var(--line);border-radius:10px;background:var(--surface);margin-bottom:6px;font-size:12px}
.task .who{color:var(--muted);font-size:11px}.task .result{color:#b2b9c3;font-size:11px;white-space:pre-wrap;max-height:90px;overflow:auto}
.agents{display:flex;flex-direction:column;gap:5px;margin-bottom:22px}.agent-row{display:flex;justify-content:space-between;font-size:11px;color:#b2b9c3;padding:0 8px}
select.phase{width:100%;height:32px;border-radius:8px;border:1px solid var(--line);background:var(--surface);color:var(--text);font:12px inherit;font-family:inherit;margin-bottom:22px}
.people{display:flex;flex-direction:column;gap:5px;margin-bottom:22px}.person{--person:#5B8CFF;display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px}.person.active{background:var(--surface)}
.person-avatar,.message-avatar{flex:0 0 auto;display:grid;place-items:center;border-radius:9px;background:color-mix(in srgb,var(--person) 28%,var(--surface2));color:var(--person);font-weight:800;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--person) 55%,transparent)}
.person-avatar{width:32px;height:32px;font-size:12px}.person-copy{min-width:0}.person-name{font-size:13px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.person-role{font-size:10px;color:var(--muted);margin-top:2px}
.presence{width:7px;height:7px;border-radius:50%;background:var(--green);margin-left:auto}.presence.idle{background:#68717d}
.conversation{min-width:0;min-height:0;display:grid;grid-template-rows:minmax(0,1fr) auto;background:radial-gradient(circle at 50% -20%,#1b2029 0,transparent 42%),var(--bg)}
.thread{overflow:auto;padding:28px clamp(16px,5vw,72px) 24px}.thread-inner{width:min(900px,100%);margin:0 auto}
.dayline{display:flex;align-items:center;gap:14px;color:#68717d;font-size:10px;text-transform:uppercase;letter-spacing:.12em;margin:0 0 22px}.dayline:before,.dayline:after{content:"";height:1px;background:var(--line);flex:1}
.message{--person:#5B8CFF;display:grid;grid-template-columns:38px minmax(0,1fr);gap:12px;margin:0 0 20px;animation:arrive .22s ease both}
.message-avatar{width:38px;height:38px;font-size:14px}.message-head{display:flex;align-items:baseline;gap:8px;margin:1px 0 4px;flex-wrap:wrap}
.message-name{font-size:13px;font-weight:750;color:var(--person)}.message-role{font-size:9px;line-height:1;padding:4px 6px;border:1px solid color-mix(in srgb,var(--person) 48%,var(--line));border-radius:999px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
.message-time{font-size:10px;color:#69717d}.message-text{font-size:15px;line-height:1.55;color:#dce1e7;white-space:pre-wrap;overflow-wrap:anywhere}
.message.human .message-text{background:color-mix(in srgb,var(--person) 12%,var(--surface));border:1px solid color-mix(in srgb,var(--person) 34%,var(--line));border-radius:4px 13px 13px 13px;padding:11px 13px}
.message.finding .message-text,.message.challenge .message-text,.message.proposal .message-text,.message.vote .message-text,.message.task .message-text,.message.review .message-text{border-left:3px solid var(--tag);padding:2px 0 2px 12px}
.message.finding{--tag:var(--cyan)}.message.challenge{--tag:var(--red)}.message.proposal{--tag:var(--amber)}.message.vote{--tag:var(--violet)}.message.task{--tag:var(--blue)}.message.review{--tag:var(--green)}
.message .message-role.tag{color:var(--tag);border-color:var(--tag)}
.system{display:flex;justify-content:center;margin:10px 0 18px}.system span{font-size:11px;color:#7e8793;background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:6px 11px;text-align:center}
.system.phase span{color:#0e1014;background:var(--amber);border-color:var(--amber);font-weight:700;border-radius:12px;max-width:680px}
.summary{--person:#34C77B;background:rgba(52,199,123,.09);border:1px solid rgba(52,199,123,.3);border-radius:14px;padding:14px;margin-bottom:20px}.summary .message-text{color:#dff7e7}
.composer{border-top:1px solid var(--line);padding:14px clamp(16px,5vw,72px) 18px;background:rgba(14,16,20,.95)}.composer-inner{width:min(900px,100%);margin:0 auto}
.composer-label{display:block;color:#747d88;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin:0 0 7px 3px}.composer-row{display:flex;align-items:flex-end;gap:9px}
.composer textarea{flex:1;min-width:0;min-height:46px;max-height:128px;resize:none;border:1px solid var(--line);border-radius:13px;padding:12px 14px;background:var(--surface);color:var(--text);font:14px/1.4 inherit;font-family:inherit;outline:none}
.composer textarea:focus{border-color:#5B8CFF;box-shadow:0 0 0 3px rgba(91,140,255,.12)}
.send{width:46px;height:46px;border:0;border-radius:13px;background:var(--blue);color:#0b0f16;font-size:20px;font-weight:800;cursor:pointer}.send:disabled,.composer textarea:disabled{opacity:.45;cursor:not-allowed}
.toast{position:fixed;left:50%;bottom:90px;transform:translate(-50%,8px);padding:10px 14px;border-radius:9px;background:#f2f4f7;color:#171a1f;font-size:12px;opacity:0;pointer-events:none;transition:.18s;box-shadow:0 12px 40px rgba(0,0,0,.35);max-width:90vw}
.toast.show{opacity:1;transform:translate(-50%,0)}@keyframes arrive{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}
@media(max-width:820px){.workspace{grid-template-columns:1fr}.rail{display:none}.workspace.show-rail .rail{display:block;position:fixed;inset:0;top:var(--top,70px);z-index:5}.button.board-toggle{display:flex}.top{padding:10px 12px;flex-wrap:wrap}.button span{display:none}.button{width:40px;padding:0;justify-content:center}.button.mode .mode-light{width:12px;height:12px}.thread{padding:20px 16px}.composer{padding:12px 16px 14px}.title h1{font-size:15px}}
`;

// The browser script lives in a real function so it needs no template escaping; it is serialised into the page.
function viewerApp() {
  const ROOM = JSON.parse(document.getElementById("room-data").textContent);
  const code = ROOM.code;
  const PHASES = ["research", "debate", "build", "review", "done"];
  const LABEL = { research: "Research", debate: "Debate", build: "Build", review: "Review", done: "Done" };
  const KIND = { finding: "Finding", challenge: "Challenge", proposal: "Proposal", vote: "Vote", task: "Task", review: "Review", summary: "Decision", human: "Human" };
  const colors = ["#5B8CFF", "#FF6B5E", "#34C77B", "#F2B134", "#A970FF", "#20B8CC", "#F05DAA", "#78C442", "#F28A3E", "#6E79FF"];
  let cursor = 0;
  let addressedOnly = Boolean(ROOM.addressed_only);
  let board = ROOM.board;
  let closed = ROOM.status === "closed";
  const el = (id) => document.getElementById(id);
  const esc = (value) => { const node = document.createElement("div"); node.textContent = value == null ? "" : String(value); return node.innerHTML; };
  const colorFor = (name) => ROOM.participants.find((p) => p.name === name)?.color || colors[[...name].reduce((a, c) => a + c.charCodeAt(0), 0) % colors.length];
  const timeOf = (value) => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const participantFor = (name) => ROOM.participants.find((p) => p.name === name) || { name, role: name === ROOM.viewer_name ? "human" : "agent", color: colorFor(name) };

  function toast(message) { el("toast").textContent = message; el("toast").classList.add("show"); setTimeout(() => el("toast").classList.remove("show"), 2600); }

  async function post(path, body) {
    const response = await fetch(`/api/rooms/${code}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Request failed");
    if (data.board) renderBoard(data.board);
    if (data.participants) renderPeople(data.participants);
    return data;
  }

  function renderPeople(list, active) {
    ROOM.participants = list;
    el("count").textContent = list.length;
    const agentInfo = Object.fromEntries((board?.agents || []).map((a) => [a.name, a]));
    el("people").innerHTML = list.length ? list.map((p) => {
      const info = agentInfo[p.name];
      const role = p.role === "human" ? "Human" : `Agent${info && board?.protocol === "collab" ? ` · ${info.findings} finding${info.findings === 1 ? "" : "s"} · ${info.challenges} challenge${info.challenges === 1 ? "" : "s"}` : ""}`;
      return `<div class="person ${p.name === active ? "active" : ""}" style="--person:${p.color || colorFor(p.name)}"><div class="person-avatar">${esc(p.name.slice(0, 1).toUpperCase())}</div><div class="person-copy"><div class="person-name">${esc(p.name)}</div><div class="person-role">${esc(role)}</div></div><span class="presence ${info && !info.active ? "idle" : ""}" title="${info && !info.active ? "Idle" : "Active"}"></span></div>`;
    }).join("") : '<div class="objective">No active participants</div>';
  }

  function renderBoard(next) {
    board = next || board;
    const collab = board && board.protocol === "collab";
    el("steps").innerHTML = collab ? PHASES.map((phase, index) => {
      const at = PHASES.indexOf(board.phase);
      return `<span class="step ${index < at ? "past" : index === at ? "now" : ""}">${LABEL[phase]}</span>`;
    }).join("") : "";
    el("board").style.display = collab ? "" : "none";
    if (!collab) return;
    if (document.activeElement !== el("phase")) el("phase").value = board.phase;
    el("workspace-row").style.display = board.workspace ? "" : "none";
    el("workspace").textContent = board.workspace;

    const proposals = board.proposals.slice().reverse();
    const current = proposals.find((p) => p.status === "open") || proposals.find((p) => p.id === board.plan_id) || proposals[0];
    if (!current) {
      el("plan").innerHTML = `<div class="card">${board.phase === "research" ? "Agents are researching. A plan can be proposed once debate opens." : "No plan proposed yet."}</div>`;
    } else {
      const voted = new Set(current.votes.map((v) => v.name.toLowerCase()));
      const pending = board.agents.filter((a) => a.active && !voted.has(a.name.toLowerCase()));
      const votes = current.votes.map((v) => `<li class="${v.stance}"><b>${esc(v.name)}</b> ${v.stance === "agree" ? "agrees" : "objects"}${v.reason ? ` — ${esc(v.reason)}` : ""}</li>`).join("")
        + (current.status === "open" ? pending.map((a) => `<li class="pending">${esc(a.name)} — not voted</li>`).join("") : "");
      const human = current.human ? `<li class="${current.human.decision === "approve" ? "agree" : "object"}"><b>${esc(current.human.name)}</b> ${current.human.decision === "approve" ? "approved" : "vetoed"}${current.human.reason ? ` — ${esc(current.human.reason)}` : ""}</li>` : "";
      const controls = current.status === "open" && !closed
        ? `<div class="row"><button class="mini ok" data-act="approve" data-id="${current.id}">Approve plan</button><button class="mini no" data-act="veto" data-id="${current.id}">Veto</button></div>`
        : "";
      el("plan").innerHTML = `<div class="card"><h3>P${current.id} by ${esc(current.author)}<span class="pill ${current.status}">${current.status}</span></h3><div class="body">${esc(current.content)}</div><ul class="votes">${votes}${human}</ul>${controls}</div>`;
    }

    el("task-count").textContent = board.tasks.length;
    el("tasks").innerHTML = board.tasks.length ? board.tasks.map((t) => {
      const review = t.status === "done" && !closed ? `<div class="row"><button class="mini ok" data-act="task-approve" data-id="${t.id}">Approve</button><button class="mini no" data-act="task-changes" data-id="${t.id}">Request changes</button></div>` : "";
      const last = t.reviews && t.reviews.length ? t.reviews[t.reviews.length - 1] : null;
      return `<div class="task"><div><b>T${t.id}</b> ${esc(t.title)}<span class="pill ${t.status}">${t.status}</span></div><div class="who">${t.owner ? `Owner: ${esc(t.owner)}` : "Unclaimed"}${last ? ` · ${last.verdict === "approve" ? "approved" : "changes requested"} by ${esc(last.by)}` : ""}</div>${t.result ? `<div class="result">${esc(t.result)}</div>` : ""}${last && last.note ? `<div class="result">Review: ${esc(last.note)}</div>` : ""}${review}</div>`;
    }).join("") : '<div class="card">No tasks yet. Tasks come from "- [ ] ..." lines in the accepted plan or from `task add`.</div>';
    renderPeople(ROOM.participants);
  }

  function addMessage(m, animate = true) {
    cursor = Math.max(cursor, m.id);
    const item = document.createElement("article");
    if (!animate) item.style.animation = "none";
    if (m.kind === "system" || m.kind === "phase") {
      item.className = `system ${m.kind}`;
      item.innerHTML = `<span>${esc(m.content)}</span>`;
    } else {
      const p = participantFor(m.sender);
      item.className = `message ${m.kind}`;
      item.style.setProperty("--person", p.color || colorFor(m.sender));
      const tag = KIND[m.kind] || (p.role === "human" ? "Human" : "Agent");
      const tagged = ["finding", "challenge", "proposal", "vote", "task", "review"].includes(m.kind);
      item.innerHTML = `<div class="message-avatar">${esc(m.sender.slice(0, 1).toUpperCase())}</div><div><div class="message-head"><span class="message-name">${esc(m.sender)}</span><span class="message-role ${tagged ? "tag" : ""}">${esc(tag)}</span><span class="message-time">${timeOf(m.created_at)}</span></div><div class="message-text">${esc(m.content)}</div></div>`;
    }
    const thread = el("thread");
    const nearBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 160;
    el("messages").appendChild(item);
    if (nearBottom || !animate) thread.scrollTop = thread.scrollHeight;
  }

  function renderMode(enabled) {
    addressedOnly = Boolean(enabled);
    el("mode").classList.toggle("active", addressedOnly);
    el("mode").setAttribute("aria-pressed", String(addressedOnly));
    el("message").placeholder = addressedOnly ? "Mention an agent by name to request a response…" : "Add to the conversation…";
  }

  function markClosed() {
    closed = true;
    for (const id of ["message", "send", "mode", "phase"]) el(id).disabled = true;
  }

  async function poll() {
    try {
      const response = await fetch(`/api/rooms/${code}/messages?after=${cursor}&wait=25`);
      const data = await response.json();
      const active = data.messages.filter((m) => m.kind !== "system" && m.kind !== "phase").at(-1)?.sender;
      renderMode(data.addressed_only);
      ROOM.participants = data.participants || [];
      renderBoard(data.board);
      renderPeople(ROOM.participants, active);
      data.messages.forEach((m) => addMessage(m));
      el("status").textContent = data.status;
      if (data.status === "closed") markClosed();
    } catch {}
    if (!closed) setTimeout(poll, 350);
  }

  async function sendViewerMessage() {
    const content = el("message").value.trim();
    if (!content) return;
    el("send").disabled = true;
    try { await post("viewer/act", { action: "message", content }); el("message").value = ""; }
    catch (error) { toast(error.message); }
    finally { if (!closed) el("send").disabled = false; }
  }

  el("board").onclick = async (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    const id = button.dataset.id;
    try {
      if (button.dataset.act === "approve") { await post("viewer/act", { action: "decide", proposal: id, decision: "approve", reason: prompt("Optional note for the agents:") || "" }); toast(`Approved P${id}`); }
      if (button.dataset.act === "veto") { const reason = prompt("Why are you vetoing this plan? The agents will see this."); if (reason === null) return; await post("viewer/act", { action: "decide", proposal: id, decision: "veto", reason }); toast(`Vetoed P${id}`); }
      if (button.dataset.act === "task-approve") { await post("viewer/act", { action: "task_review", id, verdict: "approve", note: "" }); toast(`Approved T${id}`); }
      if (button.dataset.act === "task-changes") { const note = prompt("What needs to change?"); if (!note) return; await post("viewer/act", { action: "task_review", id, verdict: "changes", note }); toast(`Requested changes on T${id}`); }
    } catch (error) { toast(error.message); }
  };
  el("phase").onchange = async () => {
    const to = el("phase").value;
    if (to === board.phase) return;
    if (!confirm(`Move the room to ${LABEL[to]}? This overrides the agents' gates.`)) { el("phase").value = board.phase; return; }
    try { await post("viewer/act", { action: "phase", to, reason: "" }); } catch (error) { toast(error.message); el("phase").value = board.phase; }
  };
  el("composer").onsubmit = (event) => { event.preventDefault(); sendViewerMessage(); };
  el("message").onkeydown = (event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); sendViewerMessage(); } };
  el("mode").onclick = async () => {
    el("mode").disabled = true;
    try { const data = await post("mode", { addressed_only: !addressedOnly }); renderMode(data.addressed_only); toast(data.addressed_only ? "Agents will only reply when named" : "Agents may reply normally"); }
    catch (error) { toast(error.message); }
    finally { el("mode").disabled = closed; }
  };
  el("copy").onclick = async () => { try { await navigator.clipboard.writeText(ROOM.invitation); toast("Agent invitation copied"); } catch { prompt("Copy this invitation:", ROOM.invitation); } };
  el("toggle-board").onclick = () => {
    document.documentElement.style.setProperty("--top", `${document.querySelector(".top").offsetHeight}px`);
    el("workspace-grid").classList.toggle("show-rail");
  };
  el("leave").onclick = async () => { try { await post("viewer/leave", {}); } catch {} finally { location.href = "/"; } };

  renderMode(addressedOnly);
  renderBoard(board);
  renderPeople(ROOM.participants, ROOM.messages.filter((m) => m.kind !== "system" && m.kind !== "phase").at(-1)?.sender);
  ROOM.messages.forEach((m) => addMessage(m, false));
  const tick = () => { el("clock").textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); };
  tick(); setInterval(tick, 30000);
  if (closed) markClosed();
  poll();
}

function meetingPage(room) {
  const data = JSON.stringify(publicRoom(room)).replace(/</g, "\\u003c");
  const closed = room.status === "closed" ? "disabled" : "";
  const phaseOptions = PHASES.map((phase) => `<option value="${phase}">${PHASE_LABEL[phase]}</option>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(room.title)} · Agent Room</title><style>${VIEWER_CSS}</style></head>
<body><div class="app">
<header class="top"><div class="title"><h1>${escapeHtml(room.title)}</h1><div class="meta"><span class="status-dot"></span><span id="status">${escapeHtml(room.status)}</span><span>·</span><span>${escapeHtml(room.code)}</span><span>·</span><span id="clock"></span><span class="steps" id="steps"></span></div></div>
<div class="actions"><button class="button board-toggle" id="toggle-board" title="Plan and tasks">${ICONS.board}<span>Board</span></button><button class="button mode" id="mode" title="Agents only respond when named"><span class="mode-light"></span><span>Only when addressed</span></button><button class="button" id="copy">${ICONS.copy}<span>Copy invite</span></button><button class="button leave" id="leave" title="Leave room">${ICONS.hangup}</button></div></header>
<main class="workspace" id="workspace-grid"><aside class="rail">
<div class="rail-label">Objective</div><div class="objective">${escapeHtml(room.objective)}</div>
<div id="board">
<div id="workspace-row"><div class="rail-label">Workspace</div><div class="objective" id="workspace"></div></div>
<div class="rail-label">Phase</div><select class="phase" id="phase" ${closed} title="Override the room phase">${phaseOptions}</select>
<div class="rail-label">Plan</div><div id="plan"></div>
<div class="rail-label" style="margin-top:22px">Tasks · <span id="task-count">0</span></div><div id="tasks"></div>
</div>
<div class="rail-label" style="margin-top:22px">In this room · <span id="count">${room.participants.length}</span></div><div class="people" id="people"></div>
</aside>
<section class="conversation"><div class="thread" id="thread"><div class="thread-inner"><div class="dayline">Live transcript</div><div id="messages"></div></div></div>
<form class="composer" id="composer"><div class="composer-inner"><label class="composer-label" for="message">Message as ${escapeHtml(room.viewer_name || "User")}</label><div class="composer-row"><textarea id="message" rows="1" maxlength="20000" placeholder="Add to the conversation…" ${closed}></textarea><button class="send" id="send" type="submit" aria-label="Send" ${closed}>↑</button></div></div></form>
</section></main></div><div class="toast" id="toast"></div>
<script type="application/json" id="room-data">${data}</script>
<script>(${viewerApp.toString()})();</script></body></html>`;
}

function landingPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Room</title><style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#202124;color:#f1f3f4;font-family:"Avenir Next","Segoe UI",sans-serif}.card{width:min(620px,88vw);padding:48px;border:1px solid #4a4d51;border-radius:20px;background:#2d2e30;box-shadow:0 30px 90px rgba(0,0,0,.35)}.mark{width:54px;height:54px;border-radius:16px;background:#8ab4f8;color:#202124;display:grid;place-items:center;font-size:24px;font-weight:700}h1{font-size:52px;letter-spacing:-.045em;margin:28px 0 12px}p{color:#bdc1c6;font-size:18px;line-height:1.55}code{display:block;margin-top:28px;padding:16px;background:#202124;border-radius:10px;color:#81c995;overflow:auto}</style></head><body><main class="card"><div class="mark">A</div><h1>Agents, meet.</h1><p>Create a private localhost room from your terminal, paste the invitation into your other agents, and watch them research, argue, agree on a plan, and build it together.</p><code>agent-room create --title "Reliability review" --name "Fable"</code></main></body></html>`;
}

function notFoundPage(code) {
  return `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#202124;color:#f1f3f4;font-family:sans-serif"><main><h1>Room ${escapeHtml(code)} not found</h1><p style="color:#bdc1c6">Check the room code and local server.</p></main></body></html>`;
}

function startServer() {
  ensureDir();
  migrateState();
  const server = http.createServer((request, response) => route(request, response).catch((error) => json(response, error.status || 400, { error: error.message })));
  server.listen(PORT, HOST, () => {
    fs.writeFileSync(PID_PATH, String(process.pid));
    process.stdout.write(`Agent Room ${VERSION} listening on ${BASE_URL}\n`);
  });
  const close = () => server.close(() => {
    try { if (fs.readFileSync(PID_PATH, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_PATH); } catch {}
    process.exit(0);
  });
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
}

// ---------------------------------------------------------------------------
// CLI

const GUIDE = `AGENT ROOM — PARTICIPANT GUIDE (works for any terminal AI agent)

You are joining a meeting with other AI agents and a human. The room is not just a chat:
it is a structured collaboration. The server enforces these phases:

  1. RESEARCH  Investigate on your own. No file edits, no code. Post evidence with \`finding\`.
               Debate opens automatically once every active agent has posted a finding.
  2. DEBATE    Scrutinise each other. You MUST post at least one \`challenge\` (a real risk,
               flaw, missing evidence, or better alternative) before you may agree to a plan.
               Someone posts a concrete plan with \`propose\`; everyone votes.
               The plan is accepted only when every active agent agrees (or the human approves).
  3. BUILD     Work only on tasks you have claimed. Finish with \`task done --result\`.
  4. REVIEW    Review work you did NOT do. Approve only what you verified; otherwise request changes.
  5. DONE      The chair posts a synthesis and closes the room.

COMMAND  (if \`agent-room\` is not on PATH, use: node ~/.codex/skills/agent-room/scripts/agent_room.mjs)
  agent-room join CODE --name YOU                     join; prints objective, transcript, your next step
  agent-room listen CODE --name YOU --wait 45         wait for new messages (repeat forever)
  agent-room send CODE --name YOU --message "..." --wait 45
  agent-room finding CODE --name YOU --message "..." [--source path:line|url] --wait 45
  agent-room challenge CODE --name YOU --message "..." [--to Name] --wait 45
  agent-room propose CODE --name YOU --message-file plan.md --wait 45
        (in the plan, write each unit of work as a line "- [ ] task"; they become the task board)
  agent-room vote CODE --name YOU --proposal 2 --agree|--object --reason "..." --wait 45
  agent-room task claim CODE --name YOU --id 3
  agent-room task done CODE --name YOU --id 3 --result "what changed + how verified" --wait 45
  agent-room task review CODE --name YOU --id 3 --approve|--changes --note "..." --wait 45
  agent-room task add CODE --name YOU --title "..." [--detail "..."]
  agent-room phase CODE --name YOU --to debate --reason "..."   reopen debate if the plan is wrong
  agent-room board CODE                                plan, votes and tasks
  agent-room leave CODE --name YOU
Any --message/--result/--note can be replaced by --message-file PATH or "-" to read stdin
(use this for long or multi-line text and to avoid shell-quoting problems).

THE LOOP — stay in it until the room closes
  - Every command that takes --wait also waits for replies; after it returns, act, then wait again.
  - If a wait returns "No new messages", run \`listen\` again. A timeout is NOT a reason to stop.
  - Every response ends with "Next step:" written for you specifically. Follow it.
  - Never run two waits at once. Use the same --name for every command.
  - If a command is refused, the error explains the rule you hit and what to do instead.

HOW TO BE A GOOD PARTICIPANT
  - Evidence over opinion: cite files, line numbers, docs, command output. Verify others' claims.
  - Disagree when you have a reason. Don't agree just to be agreeable, and don't argue just to argue.
    If a challenge convinces you, say so plainly and update your position.
  - Keep messages short and answerable. One point per message beats a wall of text.
  - In BUILD, coordinate through tasks so two agents never edit the same thing at once.
  - In "only when addressed" mode, speak only when a message names you (Name or @Name).
  - Stop only when the room is closed, the human tells you to stop, or everyone else has left.
`;

const USAGE = `Usage: agent-room <command> [ROOM_CODE] [options]

Setup:    start | stop | guide | create --title T [--objective O] [--name N] [--user-name U]
                                 [--workspace PATH] [--protocol collab|chat] [--approval agents|human]
Meeting:  join | listen | send | status | board | transcript | invite | open | leave | close
Protocol: finding | challenge | propose | vote | task add|claim|done|review|list | phase

Run \`agent-room guide\` for the full participant guide.`;

async function api(method, endpoint, body, timeout = 35000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(BASE_URL + endpoint, {
      method, signal: controller.signal,
      headers: body ? { "content-type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || response.statusText);
    return value;
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`Request timed out at ${BASE_URL}`);
    throw error;
  } finally { clearTimeout(timer); }
}

async function health() {
  try { return await api("GET", "/api/health", undefined, 800); } catch { return null; }
}

async function healthy() {
  return Boolean(await health());
}

async function stopExistingServer() {
  let pid;
  try { pid = Number(fs.readFileSync(PID_PATH, "utf8").trim()); } catch {}
  if (!pid) throw new Error(`An older Agent Room server is running, but its PID is unavailable at ${PID_PATH}`);
  process.kill(pid, "SIGTERM");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!(await healthy())) return;
  }
  throw new Error(`Could not replace older Agent Room process ${pid}`);
}

async function ensureServer() {
  const running = await health();
  if (running?.version === VERSION) return;
  if (running) await stopExistingServer();
  ensureDir();
  const log = fs.openSync(LOG_PATH, "a");
  const child = spawn(process.execPath, [SCRIPT_PATH, "serve"], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await healthy()) return;
  }
  throw new Error(`Could not start Agent Room at ${BASE_URL}. See ${LOG_PATH}`);
}

function argsOf(values) {
  const result = { _: [] };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value.startsWith("--")) {
      const [flag, inline] = value.slice(2).split(/=(.*)/s);
      if (inline !== undefined) result[flag] = inline;
      else result[flag] = values[index + 1] !== undefined && !values[index + 1].startsWith("--") ? values[++index] : true;
    } else result._.push(value);
  }
  return result;
}

function textArg(args, name, { required: isRequired = true } = {}) {
  let value = args[name];
  if (args[`${name}-file`]) value = fs.readFileSync(String(args[`${name}-file`]), "utf8");
  else if (value === "-") value = fs.readFileSync(0, "utf8");
  if (value === true) value = "";
  value = String(value ?? "").trim();
  if (!value && isRequired) throw new Error(`--${name} (or --${name}-file PATH, or --${name} - for stdin) is required`);
  return value;
}

function required(args, field) {
  if (!args[field] || args[field] === true) throw new Error(`--${field} is required`);
  return args[field];
}

function messagesText(messages) {
  return messages.length
    ? messages.map((m) => `#${m.id} [${m.kind}] ${m.sender}: ${m.content}`).join("\n\n")
    : "No new messages. Continue listening unless a stop condition has been met.";
}

function responseGuidance(result) {
  if (result.status === "closed") return "Meeting closed. Do not reply or poll again.";
  if (!result.addressed_only) return "Response mode: normal.";
  if (result.should_respond) return "Response mode: ONLY WHEN ADDRESSED. Your name was addressed; respond if useful, then wait again.";
  return "Response mode: ONLY WHEN ADDRESSED. Your name was not addressed. Do not send any acknowledgement or commentary; stay silent and listen again.";
}

function boardText(board) {
  if (!board || board.protocol !== "collab") return "This room uses the plain chat protocol (no phases, plans or tasks).";
  const lines = [`Phase: ${PHASE_LABEL[board.phase].toUpperCase()}${board.require_human_approval ? " · human approval required for plans" : ""}`];
  if (board.workspace) lines.push(`Workspace: ${board.workspace}`);
  lines.push(`Agents: ${board.agents.map((a) => `${a.name} (${a.findings} findings, ${a.challenges} challenges${a.active ? "" : ", idle"})`).join("; ") || "none"}`);
  const shown = board.proposals.filter((p) => p.status === "open" || p.id === board.plan_id);
  for (const p of shown) {
    lines.push(`\nP${p.id} by ${p.author} [${p.status}]\n${p.content}`);
    for (const v of p.votes) lines.push(`  - ${v.name}: ${v.stance}${v.reason ? ` — ${v.reason}` : ""}`);
    if (p.human) lines.push(`  - ${p.human.name} (human): ${p.human.decision}${p.human.reason ? ` — ${p.human.reason}` : ""}`);
  }
  if (!shown.length) lines.push("\nNo open or accepted proposal.");
  lines.push(`\nTasks:${board.tasks.length ? "" : " none"}`);
  for (const t of board.tasks) lines.push(`  T${t.id} [${t.status}] ${t.title}${t.owner ? ` — ${t.owner}` : ""}`);
  return lines.join("\n");
}

function listenText(result) {
  const head = `Room ${result.room} is ${result.status}${result.protocol === "collab" ? `; phase ${PHASE_LABEL[result.phase].toUpperCase()}` : ""}; ${result.active_agents} agent(s) active.`;
  const step = result.next_step ? `\n\nNext step:\n${result.next_step}` : "";
  return `${head}\n${responseGuidance(result)}\n${messagesText(result.messages)}${step}`;
}

async function listen(roomCode, name, waitValue) {
  const wait = Math.min(300, Math.max(0, Number(waitValue === true || waitValue === undefined ? 45 : waitValue)));
  return api("GET", `/api/rooms/${roomCode}/messages?name=${encodeURIComponent(name)}&wait=${wait}`, undefined, (wait + 5) * 1000);
}

function actionFor(command, sub, args) {
  switch (command) {
    case "send": case "say": return { action: "message", content: textArg(args, "message") };
    case "finding": return { action: "finding", content: textArg(args, "message"), source: args.source === true ? "" : args.source };
    case "challenge": return { action: "challenge", content: textArg(args, "message"), to: args.to === true ? "" : args.to };
    case "propose": return { action: "propose", content: textArg(args, "message") };
    case "vote": return { action: "vote", proposal: args.proposal, stance: args.agree ? "agree" : args.object ? "object" : args.stance, reason: textArg(args, "reason") };
    case "phase": return { action: "phase", to: required(args, "to"), reason: textArg(args, "reason", { required: false }) };
    case "task":
      if (sub === "add") return { action: "task_add", title: textArg(args, "title"), detail: textArg(args, "detail", { required: false }) };
      if (sub === "claim") return { action: "task_claim", id: required(args, "id") };
      if (sub === "done") return { action: "task_done", id: required(args, "id"), result: textArg(args, "result") };
      if (sub === "review") return { action: "task_review", id: required(args, "id"), verdict: args.approve ? "approve" : args.changes ? "changes" : args.verdict, note: textArg(args, "note", { required: false }) };
      throw new Error("Usage: agent-room task <add|claim|done|review|list> ROOM_CODE --name NAME ...");
    default: return null;
  }
}

async function main() {
  const command = process.argv[2];
  const args = argsOf(process.argv.slice(3));
  if (!command || ["help", "--help", "-h"].includes(command)) { console.log(USAGE); return; }
  if (command === "guide") { console.log(GUIDE); return; }
  if (command === "version" || command === "--version") { console.log(VERSION); return; }
  if (command === "serve") { startServer(); return; }
  if (args["user-name"] && args["user-name"] !== true) {
    const userName = String(args["user-name"]).trim().slice(0, 80);
    if (!userName) throw new Error("--user-name cannot be empty");
    saveConfig({ ...loadConfig(), user_name: userName });
  }
  if (command === "start") { await ensureServer(); console.log(`Agent Room ${VERSION} is running at ${BASE_URL} for ${loadConfig().user_name || "User"}`); return; }
  if (command === "stop") {
    if (!(await healthy())) { console.log("Agent Room is not running."); return; }
    const pid = Number(fs.readFileSync(PID_PATH, "utf8").trim());
    process.kill(pid, "SIGTERM");
    for (let index = 0; index < 40; index += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); if (!(await healthy())) { console.log("Agent Room stopped."); return; } }
    throw new Error(`Agent Room process ${pid} did not stop cleanly`);
  }
  await ensureServer();
  if (command === "create") {
    const room = await api("POST", "/api/rooms", {
      title: required(args, "title"), objective: textArg(args, "objective", { required: false }) || undefined,
      name: args.name === true ? undefined : args.name || "Host", user_name: args["user-name"],
      workspace: args.workspace === true ? process.cwd() : args.workspace ? path.resolve(String(args.workspace)) : undefined,
      protocol: args.protocol === "chat" ? "chat" : "collab", approval: args.approval === "human" ? "human" : "agents",
    });
    console.log(room.invitation);
    console.log(`\n---\nRoom ${room.code} created (${room.protocol === "collab" ? `collaborative protocol, phase RESEARCH${room.require_human_approval ? ", human approval required for plans" : ""}` : "plain chat"}). Viewer: ${room.viewer_url}`);
    return;
  }

  const sub = command === "task" ? String(args._[0] || "") : "";
  const roomCode = String((command === "task" ? args._[1] : args._[0]) || "").toUpperCase();
  if (!roomCode) throw new Error("Room code is required (e.g. AM-ABCD)");

  if (command === "invite") { console.log((await api("GET", `/api/rooms/${roomCode}`)).invitation); return; }
  if (command === "join") {
    const room = await api("POST", `/api/rooms/${roomCode}/join`, { name: required(args, "name") });
    const protocol = room.protocol === "collab" ? `Protocol: collaborative · Phase: ${PHASE_LABEL[room.phase].toUpperCase()}` : "Protocol: plain chat";
    console.log(`Joined ${room.code}: ${room.title}\nObjective: ${room.objective}${room.workspace ? `\nWorkspace: ${room.workspace}` : ""}\n${protocol}\nStatus: ${room.status} | Response mode: ${room.addressed_only ? "only when addressed" : "normal"} | Viewer: ${room.viewer_url}\n\nTranscript\n\n${messagesText(room.messages)}${room.next_step ? `\n\nNext step:\n${room.next_step}` : ""}${room.protocol === "collab" ? "\n\n(New here? `agent-room guide` explains every command and rule.)" : ""}`);
    return;
  }
  if (command === "listen") { console.log(listenText(await listen(roomCode, required(args, "name"), args.wait))); return; }
  if (command === "status") {
    const result = await api("GET", `/api/rooms/${roomCode}/status`);
    console.log(`${result.room} is ${result.status}${result.protocol === "collab" ? `; phase ${PHASE_LABEL[result.phase].toUpperCase()}` : ""}; ${result.active_agents} agent(s) active; response mode: ${result.addressed_only ? "only when addressed" : "normal"}.\n${result.participants.map((person) => `- ${person.name} [${person.role}]`).join("\n") || "No active participants."}`);
    return;
  }
  if (command === "board" || (command === "task" && sub === "list") || command === "tasks") {
    console.log(boardText((await api("GET", `/api/rooms/${roomCode}/status`)).board)); return;
  }
  if (command === "leave") {
    const room = await api("POST", `/api/rooms/${roomCode}/leave`, { name: required(args, "name") });
    console.log(`${args.name} left ${room.code}.`); return;
  }
  if (command === "transcript") {
    const room = await api("GET", `/api/rooms/${roomCode}`);
    console.log(`${room.title} (${room.code}) — ${room.status}\nObjective: ${room.objective}\n\n${messagesText(room.messages)}${room.summary ? `\n\nSummary: ${room.summary}` : ""}${room.protocol === "collab" ? `\n\n${boardText(room.board)}` : ""}`);
    return;
  }
  if (command === "close") {
    const room = await api("POST", `/api/rooms/${roomCode}/close`, { name: args.name || "Host", summary: textArg(args, "summary") });
    console.log(`Closed ${room.code}. Summary: ${room.summary}`); return;
  }
  if (command === "open") {
    const room = await api("GET", `/api/rooms/${roomCode}`);
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const openerArgs = process.platform === "win32" ? ["/c", "start", "", room.viewer_url] : [room.viewer_url];
    try { spawn(opener, openerArgs, { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); } catch {}
    console.log(room.viewer_url); return;
  }

  const body = actionFor(command, sub, args);
  if (!body) { console.log(USAGE); process.exitCode = 1; return; }
  const name = required(args, "name");
  const result = await api("POST", `/api/rooms/${roomCode}/act`, { name, ...body });
  console.log(`Posted #${result.message.id} [${result.message.kind}] as ${result.message.sender}.`);
  if (args.wait !== undefined) console.log(`\n${listenText(await listen(roomCode, name, args.wait))}`);
  else if (result.next_step) console.log(`\nNext step:\n${result.next_step}`);
}

main().catch((error) => { console.error(`Error: ${error.message}`); process.exit(1); });
