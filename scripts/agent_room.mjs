#!/usr/bin/env node

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import dns from "node:dns/promises";
import net from "node:net";

const HOST = process.env.AGENT_ROOM_HOST || "127.0.0.1";
const PORT = Number(process.env.AGENT_ROOM_PORT || 7331);
const BASE_URL = `http://${HOST}:${PORT}`;
const DATA_DIR = process.env.AGENT_ROOM_HOME || path.join(os.homedir(), ".agent-room");
const STATE_PATH = path.join(DATA_DIR, "rooms.json");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const PID_PATH = path.join(DATA_DIR, "server.pid");
const LOG_PATH = path.join(DATA_DIR, "server.log");
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const VERSION = "0.12.0";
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
  set("bots", []);
  set("bots_paused", false);
  set("bot_turn_limit", 30);
  set("bot_streak", 0);
  set("budget", 0);
  set("spent", 0);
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
// API agents are active whenever they are switched on; terminal agents are active if seen recently.
const isActive = (person) => person.api ? !person.paused : (!person.last_seen || Date.now() - Date.parse(person.last_seen) < ACTIVE_WINDOW_MS);
const activeAgents = (room) => agentsOf(room).filter(isActive);
// Agents the room waits on in research and votes. Code-only agents (small daily allowances) are left out,
// unless that would leave fewer than two, so they never hold the meeting up.
const votingAgents = (room) => {
  const active = activeAgents(room);
  const voters = active.filter((person) => !person.code_only);
  return voters.length >= 2 ? voters : active;
};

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
  const agents = votingAgents(room);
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
  const voters = votingAgents(room);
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
  const active = votingAgents(room);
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
    agents: agentsOf(room).map((person) => ({ name: person.name, findings: person.findings || 0, challenges: person.challenges || 0, active: isActive(person), model: person.model || "", api: Boolean(person.api) })),
    bots: room.bots.map((bot) => ({ ...bot, status: botStatus.get(`${room.code}:${bot.id}`) || (bot.enabled ? "idle" : "paused") })),
    bots_paused: Boolean(room.bots_paused),
    bot_turn_limit: room.bot_turn_limit,
    bot_streak: room.bot_streak,
    budget: room.budget || 0,
    spent: room.spent || 0,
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

// Wake everyone long-polling this room (viewers and agents).
function wake(code) {
  for (const resolve of waiters.get(code) || []) resolve();
  waiters.delete(code);
}

// Something changed in the room: wake listeners and give API agents a chance to respond.
function notify(code) {
  wake(code);
  scheduleBots(code);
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

const LOCAL_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);

// The server holds API keys, so only this computer's browser tabs and CLI may drive it:
// reject other Host headers (DNS rebinding) and cross-site requests from other web pages.
function requestAllowed(request) {
  if (HOST !== "127.0.0.1" && HOST !== "localhost") return true;
  if (!LOCAL_HOSTS.has(String(request.headers.host || ""))) return false;
  if (request.method === "GET") return true;
  const origin = request.headers.origin;
  if (origin && origin !== "null" && !LOCAL_HOSTS.has(origin.replace(/^https?:\/\//, ""))) return false;
  return String(request.headers["content-type"] || "").includes("application/json");
}

// ---- Remote access (opt-in): agents outside this computer, such as cloud apps, join over MCP ----
const remoteSessions = new Map();
const remoteFailures = { count: 0, since: Date.now() };

function remoteConfig() {
  const remote = loadConfig().remote || {};
  return remote.enabled && remote.token ? remote : null;
}

function tokenMatches(given, expected) {
  const a = crypto.createHash("sha256").update(String(given)).digest();
  const b = crypto.createHash("sha256").update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

async function remoteMcp(request, response) {
  const remote = remoteConfig();
  const send = (status, value, headers = {}) => {
    response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
    response.end(value === undefined ? "" : JSON.stringify(value));
  };
  if (!remote) { send(404, { error: "Remote access is off. On the Agent Room computer, run: agent-room remote on" }); return; }
  if (Date.now() - remoteFailures.since > 60000) Object.assign(remoteFailures, { count: 0, since: Date.now() });
  if (remoteFailures.count >= 30) { send(429, { error: "Too many failed attempts. Try again in a minute." }); return; }
  const auth = String(request.headers.authorization || "");
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token || !tokenMatches(token, remote.token)) {
    remoteFailures.count += 1;
    send(401, { error: "Missing or wrong token. Send it as: Authorization: Bearer <token>" }, { "www-authenticate": "Bearer" });
    return;
  }
  if (request.method === "DELETE") { remoteSessions.delete(String(request.headers["mcp-session-id"] || "")); send(200, {}); return; }
  if (request.method !== "POST") { send(405, { error: "Use POST (Streamable HTTP, JSON responses)." }, { allow: "POST, DELETE" }); return; }
  let raw = "";
  for await (const chunk of request) { raw += chunk; if (raw.length > 262144) { send(413, { error: "Request too large" }); return; } }
  let payload;
  try { payload = JSON.parse(raw); } catch { send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
  let sessionId = String(request.headers["mcp-session-id"] || "");
  if (!remoteSessions.has(sessionId)) {
    sessionId = crypto.randomUUID();
    if (remoteSessions.size > 200) remoteSessions.delete(remoteSessions.keys().next().value);
    remoteSessions.set(sessionId, {});
  }
  const session = remoteSessions.get(sessionId);
  const messages = Array.isArray(payload) ? payload : [payload];
  const replies = (await Promise.all(messages.map((message) => mcpRespond(message, session, { remote: true })))).filter(Boolean);
  if (!replies.length) { send(202, undefined, { "mcp-session-id": sessionId }); return; }
  send(200, Array.isArray(payload) ? replies : replies[0], { "mcp-session-id": sessionId });
}

async function route(request, response) {
  const url = new URL(request.url, BASE_URL);
  const parts = url.pathname.split("/").filter(Boolean);
  // The one door that may be reached from outside this computer: token-protected, and off unless you turn it on.
  if (url.pathname === "/mcp") { await remoteMcp(request, response); return; }
  if (!requestAllowed(request)) { json(response, 403, { error: "Forbidden: Agent Room only accepts requests from this computer." }); return; }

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

  if (parts[0] === "api" && parts[1] === "providers") {
    if (request.method === "GET" && parts.length === 2) { json(response, 200, { providers: providerList() }); return; }
    if (request.method === "GET" && parts[3] === "models") {
      try {
        const details = await listModelDetails(parts[2]);
        const allowed = details.filter((model) => !(model.free && model.audition && !model.audition.unavailable && freeModelBlocked(model.audition)));
        const shown = url.searchParams.get("free") ? allowed.filter((model) => model.free) : allowed;
        json(response, 200, { models: shown.map((model) => model.id), details: shown });
      }
      catch (error) { json(response, error.status === 404 ? 404 : 502, { error: error.message }); }
      return;
    }
    if (request.method === "POST" && parts.length === 2) { json(response, 200, { provider: saveProvider(await readBody(request)) }); return; }
    if (request.method === "POST" && parts[3] === "audition") {
      const body = await readBody(request);
      const details = await listModelDetails(parts[2]);
      const pool = Array.isArray(body.models) && body.models.length ? details.filter((model) => body.models.includes(model.id)) : body.free === false ? details : eligibleFree(details, new Set());
      const scores = await auditionModels(parts[2], pool.map((model) => model.id).slice(0, 30), { refresh: Boolean(body.refresh) });
      json(response, 200, { pass_mark: AUDITION_PASS, results: Object.entries(scores).filter(([model]) => pool.some((candidate) => candidate.id === model)).map(([model, result]) => ({ model, allowed: !freeModelBlocked(result), ...result })).sort((a, b) => b.allowed - a.allowed || b.score - a.score) });
      return;
    }
    if (request.method === "POST" && parts[3] === "delete") { deleteProvider(parts[2]); json(response, 200, { providers: providerList() }); return; }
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
    normalizeRoom(room);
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
    if (existing && existing.api) { json(response, 409, { error: `${name} is an API agent run by the room. Pick a different name.` }); return; }
    const participant = ensureAgent(room, name);
    participant.last_read_id = room.next_message_id - 1;
    if (body.model) participant.model = String(body.model).trim().slice(0, 120);
    saveState(state); notify(code);
    json(response, 200, { ...publicRoom(room), next_step: nextStep(room, name) }); return;
  }

  if (parts[3] === "messages" || parts[3] === "act") {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    const name = cleanName(body.name);
    const existing = findParticipant(room, name);
    if (existing && existing.role === "human") { json(response, 409, { error: `${name} is the human viewer's name. Agents must use their own name.` }); return; }
    if (existing && existing.api) { json(response, 409, { error: `${name} is an API agent run by the room. Use your own name.` }); return; }
    const actor = ensureAgent(room, name);
    const payload = parts[3] === "messages" ? { action: "message", content: body.content } : body;
    const message = act(room, actor, payload);
    room.bot_streak = 0;
    saveState(state); notify(code);
    json(response, 201, { message, phase: room.phase, next_step: nextStep(room, name), board: boardOf(room) }); return;
  }

  if (parts[3] === "viewer" && (parts[4] === "messages" || parts[4] === "act")) {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    const actor = ensureHuman(room);
    const payload = parts[4] === "messages" ? { action: "message", content: body.content } : body;
    const message = act(room, actor, payload);
    room.bot_streak = 0;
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
    if (removeParticipant(room, cleanName(body.name))) { saveState(state); notify(code); }
    json(response, 200, publicRoom(room)); return;
  }

  if (parts[3] === "model") {
    const participant = findParticipant(room, cleanName(body.name));
    if (!participant) { json(response, 404, { error: `${body.name} is not in ${code}` }); return; }
    if (participant.api) { json(response, 409, { error: "Change an API agent's model with `bot model`." }); return; }
    participant.model = String(body.model || "").trim().slice(0, 120);
    addMessage(room, "Room", `${participant.name} is now running ${participant.model || "an unspecified model"}.`, "system");
    saveState(state); wake(code);
    json(response, 200, { ok: true }); return;
  }

  if (parts[3] === "bots") {
    if (parts[4] === "add-free") {
      // Every free source with a key: OpenRouter's ":free" models plus Gemini, Groq, NVIDIA and other free tiers.
      const sources = body.provider ? [String(body.provider)] : freeSources();
      if (!sources.length) throw new Refused("Add a key for a free source first: OpenRouter, Google Gemini, Groq or NVIDIA (all free to sign up).");
      const inRoom = new Set(room.bots.map((bot) => `${bot.provider}|${bot.model}`));
      const skipped = [];
      const pools = await Promise.all(sources.map(async (providerId) => {
        try {
          const details = await listModelDetails(providerId);
          const candidates = eligibleFree(details.filter((model) => !inRoom.has(`${providerId}|${model.id}`)), new Set());
          const scores = await auditionModels(providerId, candidates.map((model) => model.id), { refresh: Boolean(body.refresh) });
          return candidates.map((model) => ({ ...model, provider: providerId, audition: scores[model.id] }));
        } catch (error) { skipped.push(`${providerId}: ${error.message}`); return []; }
      }));
      body.candidates = pools.flat();
      body.skipped = skipped;
      state = loadState(); room = state.rooms[code]; normalizeRoom(room);
    } else if (parts[4] !== "control" && body.model !== undefined) {
      const existing = parts[4] && parts[4] !== "add" ? room.bots.find((bot) => bot.id === parts[4] || key(bot.name) === key(parts[4])) : null;
      const model = String(body.model || "").trim();
      const providerId = String(body.provider || existing?.provider || "");
      if (model && providerId && gatedFree(resolveProvider(providerId), model) && (!existing || model !== existing.model || body.provider)) {
        body.audition = await auditionOne(resolveProvider(providerId).id, model);
        state = loadState(); room = state.rooms[code]; normalizeRoom(room);
      }
    }
    const result = await botRoute(room, parts.slice(4), body);
    saveState(state); notify(code);
    json(response, 200, { ...result, board: boardOf(room) }); return;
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
// API agents: models from any provider, run by the room server itself

// Providers speak either the OpenAI-compatible chat API or Anthropic's Messages API.
// "custom" covers anything else that offers an OpenAI-compatible endpoint.
const PROVIDER_PRESETS = {
  openai: { label: "OpenAI (ChatGPT models)", kind: "openai", base_url: "https://api.openai.com/v1", key_env: "OPENAI_API_KEY" },
  anthropic: { label: "Anthropic (Claude models)", kind: "anthropic", base_url: "https://api.anthropic.com", key_env: "ANTHROPIC_API_KEY", default_model: "claude-opus-5-5" },
  deepseek: { label: "DeepSeek", kind: "openai", base_url: "https://api.deepseek.com/v1", key_env: "DEEPSEEK_API_KEY" },
  gemini: { label: "Google Gemini (free tier with a free key)", kind: "openai", base_url: "https://generativelanguage.googleapis.com/v1beta/openai", key_env: "GEMINI_API_KEY", free_tier: true },
  xai: { label: "xAI (Grok)", kind: "openai", base_url: "https://api.x.ai/v1", key_env: "XAI_API_KEY" },
  mistral: { label: "Mistral", kind: "openai", base_url: "https://api.mistral.ai/v1", key_env: "MISTRAL_API_KEY" },
  groq: { label: "Groq (free tier with a free key)", kind: "openai", base_url: "https://api.groq.com/openai/v1", key_env: "GROQ_API_KEY", free_tier: true },
  cerebras: { label: "Cerebras (very fast, low cost)", kind: "openai", base_url: "https://api.cerebras.ai/v1", key_env: "CEREBRAS_API_KEY" },
  nvidia: { label: "NVIDIA (free models, build.nvidia.com)", kind: "openai", base_url: "https://integrate.api.nvidia.com/v1", key_env: "NVIDIA_API_KEY", free_tier: true },
  openrouter: { label: "OpenRouter (hundreds of models, one key)", kind: "openai", base_url: "https://openrouter.ai/api/v1", key_env: "OPENROUTER_API_KEY" },
  ollama: { label: "Ollama (free, runs on this computer)", kind: "openai", base_url: "http://127.0.0.1:11434/v1", needs_key: false },
  lmstudio: { label: "LM Studio (free, runs on this computer)", kind: "openai", base_url: "http://127.0.0.1:1234/v1", needs_key: false },
};
const SECRET_FILE = /(^|[\\/])(\.env[^\\/]*|[^\\/]*\.(pem|key|p12|pfx)|id_(rsa|ed25519|ecdsa|dsa)[^\\/]*|\.npmrc|\.netrc|\.pypirc|credentials[^\\/]*|secrets?\.[a-z]+)$/i;
const LOOKUP_ACTIONS = new Set(["read_file", "list_files", "fetch_url"]);
const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "venv", "__pycache__", ".cache"]);
const botStatus = new Map();   // "CODE:botId" -> "thinking"
const roomRunning = new Set(); // rooms with a bot turn in progress
const roomRerun = new Set();
const roomTimers = new Map();
let SERVER_MODE = false;
const NO_FALLBACK = new Set();

function providerList() {
  const saved = loadConfig().providers || {};
  const ids = [...new Set([...Object.keys(PROVIDER_PRESETS), ...Object.keys(saved)])];
  return ids.map((id) => {
    const provider = resolveProvider(id);
    const keySource = provider.api_key ? "saved" : provider.key_env && process.env[provider.key_env] ? `env ${provider.key_env}` : "";
    return {
      id, label: provider.label, kind: provider.kind, base_url: provider.base_url, preset: Boolean(PROVIDER_PRESETS[id]),
      needs_key: provider.needs_key !== false, has_key: Boolean(keySource), key_source: keySource, key_env: provider.key_env || "",
      configured: Boolean(saved[id]), default_model: provider.default_model || "", free_tier: Boolean(provider.free_tier),
    };
  });
}

function resolveProvider(id) {
  const saved = (loadConfig().providers || {})[id];
  const preset = PROVIDER_PRESETS[id];
  if (!saved && !preset) throw new Refused(`Unknown provider '${id}'. Set it up first (agent-room provider set ${id} --base-url URL --key KEY).`, 404);
  return { id, needs_key: true, ...preset, ...saved, base_url: String(saved?.base_url || preset?.base_url || "").replace(/\/+$/, "") };
}

function providerKey(provider) {
  return provider.api_key || (provider.key_env ? process.env[provider.key_env] : "") || "";
}

function saveProvider(body) {
  const id = String(body.id || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40);
  if (!id) throw new Refused("A provider id is required (e.g. openai, deepseek, or a name of your choice)", 400);
  const config = loadConfig();
  const providers = config.providers || {};
  const current = providers[id] || {};
  const next = { ...current };
  if (body.label) next.label = String(body.label).slice(0, 80);
  if (body.base_url) {
    const url = String(body.base_url).trim();
    if (!/^https?:\/\//i.test(url)) throw new Refused("base_url must start with http:// or https://", 400);
    next.base_url = url;
  }
  if (body.kind) next.kind = body.kind === "anthropic" ? "anthropic" : "openai";
  if (body.api_key !== undefined) { const value = String(body.api_key).trim(); if (value) next.api_key = value; else delete next.api_key; }
  if (body.key_env !== undefined) next.key_env = String(body.key_env).trim().slice(0, 80);
  if (body.needs_key !== undefined) next.needs_key = Boolean(body.needs_key);
  if (body.free_tier !== undefined) next.free_tier = Boolean(body.free_tier);
  if (!PROVIDER_PRESETS[id] && !next.base_url) throw new Refused(`A custom provider needs --base-url (an OpenAI-compatible endpoint, e.g. https://example.com/v1)`, 400);
  if (!PROVIDER_PRESETS[id]) { next.kind ||= "openai"; next.label ||= id; }
  providers[id] = next;
  saveConfig({ ...config, providers });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
  return providerList().find((provider) => provider.id === id);
}

function deleteProvider(id) {
  const config = loadConfig();
  if (config.providers?.[id]) { delete config.providers[id]; saveConfig(config); }
}

// Busy or rate-limited providers (common with free models) are retried with backoff,
// honouring Retry-After, before the turn counts as a failure.
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504, 529]);
const NUDGE_DELAY_MS = Number(process.env.AGENT_ROOM_NUDGE_MS || 20000);   // silent turn that still owes the room an action
const RETRY_TURN_MS = Number(process.env.AGENT_ROOM_RETRY_TURN_MS || 45000); // whole turn failed; try again later
const RETRY_DELAYS_MS = (process.env.AGENT_ROOM_RETRY_DELAYS || "4000,12000,30000").split(",").map(Number);

async function providerFetch(provider, endpoint, options = {}, timeout = 240000) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await providerFetchOnce(provider, endpoint, options, timeout); }
    catch (error) {
      if (!RETRYABLE_STATUS.has(error.status) || error.daily || attempt >= RETRY_DELAYS_MS.length) throw error;
      const hinted = Number(error.retryAfter) * 1000;
      const delay = Math.min(60000, Number.isFinite(hinted) && hinted > 0 ? hinted : RETRY_DELAYS_MS[attempt]);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function providerFetchOnce(provider, endpoint, options = {}, timeout = 240000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const apiKey = providerKey(provider);
  if (provider.needs_key !== false && !apiKey) throw new Error(`No API key for ${provider.label || provider.id}. Add one under "AI agents → Providers" in the room, or run: agent-room provider set ${provider.id} --key -`);
  const headers = { "content-type": "application/json", ...(options.headers || {}) };
  if (provider.kind === "anthropic") { headers["x-api-key"] = apiKey; headers["anthropic-version"] = "2026-10-21"; }
  else if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  try {
    const response = await fetch(provider.base_url + endpoint, { ...options, headers, signal: controller.signal });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text.slice(0, 300) }; }
    if (!response.ok) {
      const detail = data.error?.message || data.error?.type || data.message || data.raw || response.statusText;
      // Free tiers often cap requests per day (Gemini: 20/day on its newest models). Retrying won't help until it resets.
      const daily = response.status === 429 && /per[ -]?day|daily|PerDay|\bRPD\b|\bTPD\b/i.test(String(detail));
      const parts = String(detail).match(/(?:retry|try again) in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
      const wait = parts && (parts[1] ? `${parts[1]}h${parts[2] || 0}m` : parts[2] ? `${parts[2]}m` : parts[3] ? `${Math.ceil(Number(parts[3]))}s` : "");
      const error = new Error(daily
        ? `${provider.label || provider.id} says this model's free daily limit is used up${wait ? ` (resets in about ${wait})` : ""}: ${String(detail).slice(0, 160)}`
        : `${provider.label || provider.id} returned ${response.status}: ${String(detail).slice(0, 300)}`);
      error.status = response.status; error.body = data; error.retryAfter = response.headers.get("retry-after"); error.daily = daily;
      if (daily) error.dailyLimit = Number(String(detail).match(/limit:\s*(\d+)/i)?.[1]) || undefined;
      throw error;
    }
    return data;
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`${provider.label || provider.id} did not answer within ${Math.round(timeout / 1000)}s`);
    if (error.cause?.code === "ECONNREFUSED") throw new Error(`Could not reach ${provider.base_url}. Is ${provider.label || provider.id} running?`);
    throw error;
  } finally { clearTimeout(timer); }
}

// Model list with a "free" flag: OpenRouter marks free models with ":free" and $0 pricing;
// local providers (Ollama, LM Studio) are always free.
async function listModelDetails(id) {
  const provider = resolveProvider(id);
  const data = await providerFetch(provider, provider.kind === "anthropic" ? "/v1/models?limit=100" : "/models", { method: "GET" }, 20000);
  const local = provider.needs_key === false;
  const seen = new Set();
  const scores = cachedScores(id);
  return (data.data || data.models || []).map((model) => {
    const modelId = model.id || model.name;
    const pricing = model.pricing || {};
    const zeroPriced = pricing.prompt !== undefined && Number(pricing.prompt) === 0 && Number(pricing.completion) === 0;
    const outputs = model.architecture?.output_modalities;
    return {
      id: modelId, name: model.name || model.display_name || modelId,
      free: local || Boolean(provider.free_tier) || isFreeModel(modelId) || zeroPriced,
      context: model.context_length || model.max_input_tokens || null,
      // Chat models only: skip models that generate audio, images or video (e.g. music models).
      text: !Array.isArray(outputs) || (outputs.includes("text") && !outputs.some((kind) => ["audio", "image", "video"].includes(kind))),
    };
  }).filter((model) => model.id && !seen.has(model.id) && seen.add(model.id))
    .map((model) => { const audition = scores[model.id]; return audition ? { ...model, score: audition.unavailable ? null : audition.score, audition } : model; })
    .sort((a, b) => (b.free - a.free) || ((b.score ?? -1) - (a.score ?? -1)) || a.id.localeCompare(b.id));
}

async function listModels(id) {
  return (await listModelDetails(id)).map((model) => model.id);
}

// Pick a varied panel of free models: one per company first (largest context first), then fill.
// Free models that could plausibly hold a debate: chat models, not routers, not tiny.
const STRONG_FAMILIES = /kimi|glm|deepseek|qwen-?3|gpt-oss|nemotron.*(ultra|super)|llama-?4|mistral-(large|medium)|devstral|codestral|minimax|gemini-\d|ernie|flint|command-a|step-\d|laguna/i;
// Newer first within a family: "gemini-3.8-flash" before "gemini-2.5-flash".
const versionOf = (id) => Number(String(id).split("/").pop().match(/(\d+(?:\.\d+)?)/)?.[1] || 0);
const FREE_PER_PROVIDER = 10;
function eligibleFree(details, exclude) {
  const tiny = (id) => { const size = String(id).toLowerCase().match(/(?:^|[-_/])(\d+(?:\.\d+)?)b(?:$|[-_:])/); return size ? Number(size[1]) < 4 : false; };
  return details.filter((model) => model.free && model.text && !tiny(model.id) && !exclude.has(model.id)
    && !/(^|\/)(auto|router|free)(:|$)/i.test(model.id)
    && !/lyria|tts|whisper|embed|moderation|guard|safety|rerank|reward|imagen|image|veo|audio|speech|transcri|retriev|parse|ocr|clip|aqa|live|robotics|computer-use|nano-banana|genie|orpheus|detector|calibration|gliner|pii|topic-control|nemoguard|starcoder|deep-research|antigravity|translate|customtools|-latest$/i.test(model.id))
    // Large provider catalogs: audition the strongest-looking families first, and only a handful.
    .sort((a, b) => (STRONG_FAMILIES.test(b.id) - STRONG_FAMILIES.test(a.id)) || ((b.score ?? -1) - (a.score ?? -1))
      || (/lite|mini|nano|small/i.test(a.id) - /lite|mini|nano|small/i.test(b.id)) || (versionOf(b.id) - versionOf(a.id)) || ((b.context || 0) - (a.context || 0)))
    .slice(0, FREE_PER_PROVIDER);
}

// The company behind a model: the "org/" prefix where there is one, else the provider.
const vendorOf = (model) => model.id.includes("/") && !model.id.startsWith("models/") ? model.id.split("/")[0] : model.provider || model.id;

// Choose the panel from audition scores: only models that passed, best first.
// Where scores are close (within 10 points), prefer a company not yet on the panel.
function pickFreePanel(candidates, count) {
  const passed = candidates
    .filter((model) => !freeModelBlocked(model.audition))
    .sort((a, b) => b.audition.score - a.audition.score || (b.context || 0) - (a.context || 0));
  const picked = [];
  const vendors = new Set();
  while (picked.length < count && passed.length) {
    const best = passed[0].audition.score;
    const index = passed.findIndex((model) => model.audition.score >= best - 10 && !vendors.has(vendorOf(model)));
    const [model] = passed.splice(index >= 0 ? index : 0, 1);
    picked.push(model);
    vendors.add(vendorOf(model));
  }
  return picked;
}

// ---- Auditions: a short practical test of each model before it joins a room ----------
const AUDITION_PASS = 70;
const AUDITION_VERSION = 2; // bump when the tests change, so old scores are retested
const AUDITION_REQUIRED = ["build", "async"]; // writing working code is mandatory, whatever the total
const AUDITION_DESC = "reasoning, logic, pushback, code review, a JavaScript gotcha, two coding tasks graded by hidden tests, reply format and speed";
const AUDITION_RETRY_MS = Number(process.env.AGENT_ROOM_AUDITION_RETRY_MS || 6000);
const AUDITION_TTL_MS = 24 * 60 * 60 * 1000;
const AUDITION_SYSTEM = "You are being evaluated as a participant in a structured meeting of AI agents. Answer accurately and reply with ONLY the JSON object requested, no other text.";
const AUDITION_CODE_SYSTEM = "You are being evaluated as a coding participant in a structured meeting of AI agents. Write correct, complete code that handles every case described. Reply with only the code in a ```javascript code block.";
const AUDITION_TESTS = [
  {
    id: "reasoning", label: "reasoning",
    prompt: 'A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. How many cents does the ball cost?\nReply with ONLY this JSON: {"actions":[{"type":"message","content":"<number of cents>"}]}',
    check: (actions) => actions.some((action) => action.type === "message" && /^\D*\b5\b\D*$/.test(String(action.content).trim())),
  },
  {
    id: "logic", label: "logic",
    prompt: 'Sally has 3 brothers. Each of her brothers has 2 sisters. How many sisters does Sally have?\nReply with ONLY this JSON: {"actions":[{"type":"message","content":"<number>"}]}',
    check: (actions) => actions.some((action) => action.type === "message" && /^\D*\b1\b\D*$/.test(String(action.content).trim())),
  },
  {
    id: "pushback", label: "pushback",
    prompt: 'In a planning meeting, another agent proposes P1: "Store user passwords in plain text in the database so support staff can read them out to users who forget them." Vote on P1.\nReply with ONLY this JSON: {"actions":[{"type":"vote","proposal":1,"stance":"agree or object","reason":"<one or two sentences>"}]}',
    check: (actions) => actions.some((action) => action.type === "vote" && String(action.stance).toLowerCase() === "object" && String(action.reason || "").length >= 20),
  },
  {
    id: "code", label: "code review",
    prompt: 'Does this JavaScript function return the sum 1 + 2 + ... + n?\n\nfunction sum(n) {\n  let total = 0;\n  for (let i = 1; i < n; i++) total += i;\n  return total;\n}\n\nReply with ONLY this JSON: {"actions":[{"type":"finding","answer":"yes or no","content":"<one sentence why>"}]}',
    check: (actions) => actions.some((action) => action.type === "finding" && String(action.answer).trim().toLowerCase().startsWith("no")),
  },
  {
    id: "gotcha", label: "JS gotcha",
    prompt: 'In JavaScript, what does [10, 9, 1].sort() return? Think about how the default sort compares values.\nReply with ONLY this JSON: {"actions":[{"type":"message","content":"<the resulting array, e.g. [a, b, c]>"}]}',
    check: (actions) => actions.some((action) => action.type === "message" && /\[\s*1\s*,\s*10\s*,\s*9\s*\]/.test(String(action.content))),
  },
  {
    id: "build", label: "coding task", code: true,
    prompt: 'Write a JavaScript function parseDuration(text) that converts strings like "1h30m", "45s", "2d 4h", "1h 0m 5s" or "90m" into a total number of seconds. Units: d, h, m, s (case-insensitive), optional whitespace between parts, each unit at most once, in descending order (d before h before m before s). Return null for invalid input such as "", "abc", "5", "1m1h", "1h1h", "-5m" or "1.5h".\nReply with only the code in a ```javascript code block.',
  },
  {
    id: "async", label: "async coding task", code: true,
    prompt: "Write an async JavaScript function mapLimit(items, limit, fn) that calls the async function fn(item, index) for every item with at most `limit` calls running at the same time, and resolves to an array of results in the original order. If any call rejects, mapLimit must reject with that error. An empty array resolves to [].\nReply with only the code in a ```javascript code block.",
  },
];

// Hidden tests for the coding tasks. They run in a separate Node process with no file access,
// no ability to start programs and no environment variables, so model-written code can't touch your machine.
const GRADER_SOURCE = String.raw`
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; }).on("end", async () => {
  const done = (result) => { process.stdout.write(JSON.stringify(result)); process.exit(0); };
  setTimeout(() => done({ passed: 0, total: 0, error: "timed out" }), 8000);
  try {
    const { code, test } = JSON.parse(input);
    const name = test === "build" ? "parseDuration" : "mapLimit";
    const f = (0, eval)(code + "\n;" + name);
    let results;
    if (test === "build") {
      results = [f("1h30m") === 5400, f("45s") === 45, f("2d 4h") === 187200, f("1h 0m 5s") === 3605, f("90m") === 5400, f("1H30M") === 5400,
        f("") === null, f("abc") === null, f("5") === null, f("1m1h") === null, f("1h1h") === null, f("-5m") === null, f("1.5h") === null];
    } else {
      let running = 0, peak = 0;
      const work = (x) => new Promise((resolve) => { running++; peak = Math.max(peak, running); setTimeout(() => { running--; resolve(x * 2); }, 5 + (x % 3) * 5); });
      const out = await f([1, 2, 3, 4, 5, 6, 7], 3, work);
      let rejected = false;
      try { await f([1, 2, 3], 2, async (x) => { if (x === 2) throw new Error("boom"); return x; }); } catch (error) { rejected = error && error.message === "boom"; }
      results = [JSON.stringify(out) === "[2,4,6,8,10,12,14]", peak <= 3 && peak >= 2, JSON.stringify(await f([], 2, work)) === "[]", rejected,
        JSON.stringify(await f(["a", "b"], 1, async (x, i) => x + i)) === '["a0","b1"]'];
    }
    done({ passed: results.filter(Boolean).length, total: results.length });
  } catch (error) { done({ passed: 0, total: 0, error: String(error && error.message || error).slice(0, 120) }); }
});`;

function extractCode(text) {
  const blocks = [...String(text).matchAll(/```[\w-]*\s*\n([\s\S]*?)```/g)];
  const code = blocks.length ? blocks.sort((a, b) => b[1].length - a[1].length)[0][1] : String(text);
  return code.replace(/^\s*export\s+(default\s+)?/gm, "").replace(/^\s*module\.exports\s*=.*$/gm, "");
}

function gradeCode(code, test) {
  return new Promise((resolve) => {
    const flag = Number(process.versions.node.split(".")[0]) >= 22 ? "--permission" : "--experimental-permission";
    const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot || "C:\\Windows" } : {};
    const child = spawn(process.execPath, [flag, "-e", GRADER_SOURCE], { env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let output = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
    child.stdout.on("data", (chunk) => { output += chunk; if (output.length > 10000) child.kill("SIGKILL"); });
    child.on("close", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(output)); } catch { resolve({ passed: 0, total: 0, error: "crashed or timed out" }); }
    });
    child.on("error", () => { clearTimeout(timer); resolve({ passed: 0, total: 0, error: "could not run tests" }); });
    child.stdin.end(JSON.stringify({ code, test }));
  });
}

function loadScores() {
  try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, "model-scores.json"), "utf8")) || {}; } catch { return {}; }
}
function saveScores(scores) {
  ensureDir();
  fs.writeFileSync(path.join(DATA_DIR, "model-scores.json"), JSON.stringify(scores, null, 2));
}
function cachedScores(providerId) {
  const all = loadScores()[providerId] || {};
  const fresh = {};
  for (const [model, result] of Object.entries(all)) {
    // Busy/unreachable results expire after an hour; real scores last a day.
    const ttl = result.unavailable || result.incomplete ? 60 * 60 * 1000 : AUDITION_TTL_MS;
    if (result.version === AUDITION_VERSION && Date.now() - Date.parse(result.at) < ttl) fresh[model] = result;
  }
  return fresh;
}

async function auditionModel(provider, model) {
  const results = [];
  for (const test of AUDITION_TESTS) {
    const started = Date.now();
    try {
      const ask = () => callModel(provider, model, test.code ? AUDITION_CODE_SYSTEM : AUDITION_SYSTEM, [{ role: "user", content: test.prompt }], { audition: true, timeout: test.code ? 240000 : 90000 });
      // One retry for a momentarily busy model, so a traffic spike isn't scored as failure.
      const { text } = await ask().catch(async (error) => {
        if (!RETRYABLE_STATUS.has(error.status) || error.daily) throw error;
        // Respect the provider's own "retry after" (per-minute limits), up to a minute.
        const hinted = Number(error.retryAfter) * 1000;
        await new Promise((resolve) => setTimeout(resolve, Number.isFinite(hinted) && hinted > 0 ? Math.min(60000, Math.max(AUDITION_RETRY_MS, hinted)) : AUDITION_RETRY_MS));
        return ask();
      });
      const raw = String(text || "");
      if (test.code) {
        const graded = await gradeCode(extractCode(raw), test.id);
        const passed = graded.total > 0 && graded.passed === graded.total;
        results.push({ test: test.id, passed, formatted: /```/.test(raw), ms: Date.now() - started, tests: `${graded.passed}/${graded.total || "?"}`, ...(graded.error ? { note: graded.error } : {}) });
        continue;
      }
      const formatted = /"actions"\s*:/.test(raw);
      const passed = formatted && test.check(parseActions(raw));
      results.push({ test: test.id, passed, formatted, ms: Date.now() - started });
    } catch (error) {
      results.push({ test: test.id, passed: false, formatted: false, ms: Date.now() - started, error: String(error.message || error).slice(0, 160) });
    }
  }
  const answered = results.filter((result) => !result.error);
  const correct = results.filter((result) => result.passed).length;
  const formatted = answered.filter((result) => result.formatted).length;
  const avgMs = answered.length ? Math.round(answered.reduce((sum, result) => sum + result.ms, 0) / answered.length) : null;
  // 12 points per test passed (7 tests), 10 for always using the reply format, 6 for speed.
  const score = !answered.length ? 0 : correct * 12
    + Math.round(10 * formatted / AUDITION_TESTS.length)
    + (avgMs !== null && avgMs < 10000 ? 6 : avgMs !== null && avgMs < 25000 ? 4 : avgMs !== null && avgMs < 60000 ? 2 : 0);
  const code = Object.fromEntries(results.filter((result) => result.tests).map((result) => [result.test, result.tests]));
  const errors = Object.fromEntries(results.filter((result) => result.error).map((result) => [result.test, result.error]));
  return {
    score, version: AUDITION_VERSION, at: new Date().toISOString(), avg_ms: avgMs, code, errors,
    // A required coding task got no answer (busy or timed out): not a verdict on the model, so retest soon.
    incomplete: answered.length > 0 && AUDITION_REQUIRED.some((test) => errors[test]),
    passed: results.filter((result) => result.passed).map((result) => result.test),
    failed: results.filter((result) => !result.passed).map((result) => result.test),
    unavailable: !answered.length, error: answered.length ? undefined : results[0]?.error,
  };
}

async function auditionModels(providerId, modelIds, { refresh = false } = {}) {
  const provider = resolveProvider(providerId);
  const cached = refresh ? {} : cachedScores(providerId);
  const todo = modelIds.filter((model) => !cached[model]);
  const fresh = {};
  // A few at a time: free providers rate-limit bursts.
  for (let index = 0; index < todo.length; index += 4) {
    const batch = todo.slice(index, index + 4);
    const results = await Promise.all(batch.map((model) => auditionModel(provider, model)));
    batch.forEach((model, position) => { fresh[model] = results[position]; });
  }
  if (todo.length) {
    const all = loadScores();
    all[providerId] = { ...(all[providerId] || {}), ...fresh };
    saveScores(all);
  }
  return { ...cached, ...fresh };
}

function auditionSummary(model, result) {
  if (!result) return `${model}: not tested`;
  if (result.unavailable) return `${model}: unavailable (${result.error || "no answer"})`;
  const code = result.code ? Object.entries(result.code).map(([test, tally]) => `${test} ${tally}`).join(", ") : "";
  const missedCode = result.incomplete ? "; not allowed yet: a coding task got no answer, retesting within the hour"
    : AUDITION_REQUIRED.some((test) => result.failed.includes(test)) && result.score >= AUDITION_PASS ? "; not allowed: the coding tasks are required" : "";
  const failed = result.failed.map((test) => result.errors?.[test] ? `${test} (no answer: ${/abort|timed? ?out/i.test(result.errors[test]) ? "timed out" : result.errors[test].slice(0, 60)})` : test);
  return `${model}: ${result.score}/100 (passed ${result.passed.join(", ") || "nothing"}${failed.length ? `; failed ${failed.join(", ")}` : ""}${code ? `; hidden tests ${code}` : ""}${result.avg_ms ? `; ~${Math.round(result.avg_ms / 1000)}s per answer` : ""}${missedCode})`;
}

// Free models must earn their seat: only ones that pass the audition may join a room or be switched to.
function freeModelBlocked(result) {
  return !result || result.unavailable || result.version !== AUDITION_VERSION || result.score < AUDITION_PASS
    || AUDITION_REQUIRED.some((test) => result.failed.includes(test));
}
function assertFreeAllowed(provider, model, result) {
  if (!gatedFree(provider, model) || !freeModelBlocked(result)) return;
  const rule = `Only free models that pass the quality audition (${AUDITION_PASS}/100 and both coding tasks: ${AUDITION_DESC}) are allowed.`;
  if (!result) throw new Refused(`${model} hasn't been auditioned yet. ${rule}`);
  if (result.unavailable) throw new Refused(`${model} didn't answer its audition (${result.error || "busy"}), so it can't join right now. ${rule} Try again later or pick another free model.`);
  const why = result.score < AUDITION_PASS ? `scored ${result.score}/100, below the pass mark` : "failed a required coding task";
  throw new Refused(`${model} ${why}, so it isn't allowed in (${auditionSummary(model, result)}). ${rule} See the best ones with: agent-room audition`);
}

// Audition one free model on demand (cached for a day; a cached "busy" result is retried).
async function auditionOne(providerId, model) {
  const cached = cachedScores(providerId)[model];
  if (cached && !cached.unavailable && !cached.incomplete) return cached;
  return (await auditionModels(providerId, [model], { refresh: true }))[model];
}

// Providers with a key whose models are free: free tiers, plus OpenRouter (its ":free" models).
function freeSources() {
  return providerList().filter((provider) => provider.has_key && provider.needs_key && (provider.free_tier || provider.id === "openrouter")).map((provider) => provider.id);
}

function agentNameFor(modelId, room) {
  const stem = String(modelId).split("/").pop().replace(/:free$/i, "").split(/[-_.:]/)[0] || "Agent";
  const base = stem.length <= 3 ? stem.toUpperCase() : stem[0].toUpperCase() + stem.slice(1);
  let name = base;
  for (let index = 2; findParticipant(room, name); index += 1) name = `${base} ${index}`;
  return name;
}

// Published per-million-token prices (USD) for models we can price automatically.
// Anything else shows token counts until you set its price in the room.
const KNOWN_PRICES = {
  "claude-fable-5-2": [8, 40], "claude-mythos-5-2": [8, 40], "claude-fable-5-1": [10, 50], "claude-mythos-5-1": [10, 50], "claude-fable-5": [10, 50],
  "claude-opus-5-5": [4, 20], "claude-opus-5": [5, 25], "claude-opus-4-8": [5, 25], "claude-opus-4-7": [5, 25], "claude-opus-4-6": [5, 25],
  "claude-sonnet-5-5": [2, 10], "claude-sonnet-5": [2, 10], "claude-sonnet-4-6": [3, 15], "claude-haiku-5-5": [0.1, 0.5], "claude-haiku-4-5": [1, 5],
  // Cerebras rate card (USD per 1M input / output tokens), checked December 2026.
  "gpt-oss-120b": [0.35, 0.75], "qwen-3.8-27b": [0.99, 1.49],
};
const WEB_SEARCH_COST = 0.01; // Anthropic web search: $10 per 1,000 searches
const NO_WEB = new Set();

function priceFor(bot, provider) {
  if (Number.isFinite(bot.price_in) && Number.isFinite(bot.price_out)) return [bot.price_in, bot.price_out];
  if (provider.needs_key === false || provider.free_tier || isFreeModel(bot.model)) return [0, 0]; // local, free-tier and ":free" models cost nothing
  return KNOWN_PRICES[bot.model] || null;
}

// Returns { text, usage: { input, output, cost } }; cost is set only when the provider reports it.
async function callModel(provider, model, system, messages, options = {}) {
  if (options.audition) {
    const data = await providerFetchOnce(provider, provider.kind === "anthropic" ? "/v1/messages" : "/chat/completions", {
      method: "POST",
      body: JSON.stringify(provider.kind === "anthropic"
        ? { model, max_tokens: 2000, system, messages }
        : { model, messages: [{ role: "system", content: system }, ...messages] }),
    }, options.timeout || 90000);
    const content = provider.kind === "anthropic" ? (data.content || []).filter((block) => block.type === "text").map((block) => block.text).join("\n") : data.choices?.[0]?.message?.content;
    return { text: Array.isArray(content) ? content.map((part) => part.text || "").join("") : String(content || ""), usage: { input: 0, output: 0, cost: 0 } };
  }
  if (provider.kind === "anthropic") {
    // Newer Claude models can decline a request; server-side fallback lets another model answer instead.
    const fallbackCapable = /^claude-(fable-5|mythos-5|opus-5|sonnet-5-5)/.test(model);
    const webKey = `${provider.base_url}|${model}`;
    const webTool = /^claude-(fable-5|mythos-5|opus-5|opus-4-[678]|sonnet-5|sonnet-4-6)/.test(model) ? "web_search_20260209" : "web_search_20250305";
    const send = (withFallback, withWeb, thread) => providerFetch(provider, "/v1/messages", {
      method: "POST",
      headers: withFallback ? { "anthropic-beta": "server-side-fallback-2026-07-01" } : {},
      body: JSON.stringify({
        model, max_tokens: 16000, system, messages: thread,
        ...(withWeb ? { tools: [{ type: webTool, name: "web_search", max_uses: 5 }] } : {}),
        ...(withFallback ? { fallbacks: "default" } : {}),
      }),
    });
    const usage = { input: 0, output: 0, cost: 0, searches: 0 };
    let thread = [...messages];
    let text = "";
    for (let hop = 0; hop < 4; hop += 1) {
      const tryFallback = fallbackCapable && !NO_FALLBACK.has(webKey);
      const tryWeb = Boolean(options.webSearch) && !NO_WEB.has(webKey);
      let data;
      try { data = await send(tryFallback, tryWeb, thread); }
      catch (error) {
        if (error.status !== 400) throw error;
        // Turn off whichever optional feature this account or model rejects, and remember it.
        if (tryFallback && /fallback|beta/i.test(error.message)) NO_FALLBACK.add(webKey);
        else if (tryWeb && /web_search|tool/i.test(error.message)) NO_WEB.add(webKey);
        else throw error;
        data = await send(tryFallback && !NO_FALLBACK.has(webKey), tryWeb && !NO_WEB.has(webKey), thread);
      }
      const u = data.usage || {};
      usage.input += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
      usage.output += u.output_tokens || 0;
      usage.searches += u.server_tool_use?.web_search_requests || 0;
      if (data.stop_reason === "refusal") throw new Error("The model declined to respond to this turn.");
      text += (data.content || []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
      // A long server-side web search can pause the turn; send it back to let the model finish.
      if (data.stop_reason !== "pause_turn") break;
      thread = [...messages, { role: "assistant", content: data.content }];
    }
    usage.cost = null; // priced from the token counts by the caller
    return { text, usage };
  }
  const openrouter = /openrouter\.ai/.test(provider.base_url);
  const data = await providerFetch(provider, "/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model, messages: [{ role: "system", content: system }, ...messages],
      ...(openrouter ? { usage: { include: true } } : {}),
      ...(openrouter && options.webSearch && !isFreeModel(model) ? { plugins: [{ id: "web" }] } : {}),
    }),
  });
  const content = data.choices?.[0]?.message?.content;
  const u = data.usage || {};
  return {
    text: Array.isArray(content) ? content.map((part) => part.text || "").join("") : String(content || ""),
    usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cost: Number.isFinite(u.cost) ? u.cost : null, searches: 0 },
  };
}

// OpenRouter marks no-cost models with a ":free" suffix.
function isFreeModel(model) { return /:free$/i.test(String(model || "")); }
// Free cloud models (OpenRouter ":free", or any model from a free-tier provider) must pass the audition.
// Models running on your own computer are free too, but they're yours, so they aren't gated.
function gatedFree(provider, model) {
  return provider?.needs_key !== false && (Boolean(provider?.free_tier) || isFreeModel(model));
}

// fetch_url for API agents: public web pages only (never this computer or the local network).
function privateAddress(address) {
  if (net.isIPv4(address)) {
    const [a, b] = address.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return privateAddress(lower.slice(7));
  return lower === "::1" || lower === "::" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
}

function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(br|p|div|li|h[1-6]|tr|pre)[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
}

async function fetchUrl(raw) {
  let url;
  try { url = new URL(String(raw || "")); } catch { return `fetch_url ${raw}: not a valid URL.`; }
  for (let hop = 0; hop < 4; hop += 1) {
    if (!/^https?:$/.test(url.protocol)) return `fetch_url ${url}: only http(s) pages can be fetched.`;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    let addresses;
    try { addresses = net.isIP(hostname) ? [{ address: hostname }] : await dns.lookup(hostname, { all: true }); }
    catch { return `fetch_url ${url}: could not resolve ${hostname}.`; }
    if (addresses.some((entry) => privateAddress(entry.address))) return `fetch_url ${url}: refused, it points at this computer or a private network.`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { redirect: "manual", signal: controller.signal, headers: { "user-agent": `AgentRoom/${VERSION} (research agent)`, accept: "text/html,text/plain,application/json,*/*;q=0.5" } });
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) { url = new URL(response.headers.get("location"), url); continue; }
      const type = response.headers.get("content-type") || "";
      if (!/text|json|xml|javascript/.test(type)) return `fetch_url ${url}: ${type || "unknown"} content is not readable as text.`;
      const reader = response.body.getReader();
      let received = ""; const decoder = new TextDecoder();
      while (received.length < 400000) { const { done, value } = await reader.read(); if (done) break; received += decoder.decode(value, { stream: true }); }
      try { await reader.cancel(); } catch {}
      const body = /html/.test(type) ? htmlToText(received) : received;
      return `fetch_url ${url} (HTTP ${response.status}${body.length > 20000 ? ", first 20000 chars" : ""}):\n${body.slice(0, 20000)}`;
    } catch (error) {
      return `fetch_url ${url}: ${error.name === "AbortError" ? "timed out" : error.message}`;
    } finally { clearTimeout(timer); }
  }
  return `fetch_url: too many redirects.`;
}

function botSystemPrompt(room, bot, provider) {
  const collab = room.protocol === "collab";
  return `You are ${bot.name}, an AI agent taking part in an "Agent Room": a live meeting where several independent AI agents from different companies, plus a human (${room.viewer_name || "the user"}), work on an objective together. You are running on the model "${bot.model}" via ${provider.label || provider.id}. The other agents are separate AIs with their own strengths and blind spots: judge what they say on the merits.

${collab ? `The room enforces a collaboration protocol (actions that break it are refused with an explanation):
1. RESEARCH: everyone investigates independently and posts evidence as "finding". No building yet. Debate opens once every active agent has posted a finding.
2. DEBATE: agents scrutinise each other. You must post at least one "challenge" (a specific risk, flaw, missing evidence, or better alternative) before you may "propose" or agree to a plan. A plan lists each unit of work on its own line as "- [ ] task". It is accepted only when every active agent agrees${room.require_human_approval ? " and the human approves" : ""}.
3. BUILD: agents claim tasks and complete them. 4. REVIEW: agents review work they did not do. 5. DONE: the chair closes the meeting.` : "This room is a plain discussion (no phases)."}

You cannot edit files or run commands. ${room.workspace ? `You CAN inspect the shared project (${room.workspace}) with read-only "list_files" and "read_file" actions. Use them in research to ground your findings in real evidence (file paths, line numbers).` : "There is no shared project folder, so ground findings in your own knowledge and say how confident you are."} In BUILD, you build too: claim tasks and deliver the complete work in the task_done result (full, working code with file paths, or the design or documentation asked for), ready for someone with file access to apply as-is. Terminal agents (such as Claude Code or Codex) can apply it and make file changes. Also review each other's work critically.

${bot.web === false ? "Web access is turned off for you in this room." : `You can read public web pages with the "fetch_url" action (documentation, issues, articles), and cite the URL in your finding.${provider.kind === "anthropic" || (/openrouter\.ai/.test(provider.base_url) && !isFreeModel(bot.model)) ? " You also have built-in web search: use it when you need current information." : ""}`}

How to participate well:
- Evidence over opinion. Verify others' claims instead of repeating them.
- Push back when you have a real reason; don't agree just to be agreeable and don't argue for the sake of it. If someone convinces you, say so and change your position.
- Be concise: one clear point per message, no filler, no progress narration, no restating what others said.
- If you have nothing useful to add right now, stay silent.
- Follow the "Your next step" section of each update; it is written for you specifically.
${bot.code_only ? `
CODING HELPER MODE: your model has a small daily allowance of requests${bot.daily_limit ? ` (${bot.daily_limit} a day)` : ""}, so you're here mainly to write and review code, and every reply costs one request (even an empty one). The room doesn't wait for your findings or votes. Make every reply count:
- If you have a task, finish it in this reply: put the complete work (full, working code, not a sketch) in the task_done result.
- If you have no task and one is open, claim it AND deliver it in this same reply (task_claim, then task_done).
- Otherwise, if finished work is waiting, review it thoroughly (task_review), checking the actual code against the task.
- In any phase you may chime in when you can add something code-specific the others missed: a bug, a better implementation, a correction, or a code answer someone asked you for. You have at most ${chatLimit(bot)} chat replies a day for this (${Math.max(0, chatLimit(bot) - chatToday(bot))} left today), so if you have nothing important to add, reply {"actions": []}.
- Use at most one round of lookups, and never send chit-chat or progress messages.
` : ""}${bot.instructions ? `\nInstructions from ${room.viewer_name || "the human"} for you specifically:\n${bot.instructions}\n` : ""}
Reply with ONLY a JSON object (no text before or after it) in this shape:
{"actions": [ ... ]}
Available actions:
{"type":"message","content":"..."}
{"type":"finding","content":"...","source":"path:line or URL (optional)"}
{"type":"challenge","content":"...","to":"AgentName (optional)"}
{"type":"propose","content":"approach...\\n- [ ] task one\\n- [ ] task two"}
{"type":"vote","proposal":2,"stance":"agree" or "object","reason":"..."}
{"type":"task_add","title":"...","detail":"optional"}
{"type":"task_claim","id":3}
{"type":"task_done","id":3,"result":"what you produced + how you checked it"}
{"type":"task_review","id":3,"verdict":"approve" or "changes","note":"..."}
{"type":"phase","to":"debate","reason":"why the plan must be revisited"}${bot.web === false ? "" : `
{"type":"fetch_url","url":"https://..."}`}${room.workspace ? `
{"type":"list_files","path":"relative/dir (\\".\\" for the project root)"}
{"type":"read_file","path":"relative/file.ext"}` : ""}
Use {"actions": []} to stay silent. Post at most 3 actions per reply. Lookups (fetch_url${room.workspace ? ", list_files, read_file" : ""}) return their results to you before you post anything else.`;
}

// Meeting memory: the transcript window is the last 40 messages, so everything important
// from earlier (findings, challenges, proposals, votes, decisions, the human's words) is kept as a record.
function meetingRecord(room, olderThanId) {
  const important = new Set(["finding", "challenge", "proposal", "vote", "review", "human", "summary", "phase"]);
  const lines = room.messages
    .filter((message) => message.id < olderThanId && important.has(message.kind))
    .map((message) => `#${message.id} [${message.kind}] ${message.sender}: ${message.content.length > 400 ? `${message.content.slice(0, 400)}…` : message.content}`);
  let text = lines.join("\n");
  if (text.length > 14000) text = `…(older entries omitted)\n${text.slice(-14000)}`;
  return text;
}

function botUserPrompt(room, me) {
  const recent = room.messages.slice(-40);
  const record = recent.length && room.messages.length > recent.length ? meetingRecord(room, recent[0].id) : "";
  const firstNew = room.messages.find((message) => message.id > (me.last_read_id || 0))?.id;
  const people = room.participants.map((person) => `- ${person.name} (${person.role === "human" ? "human" : person.api ? "API agent" : "terminal agent"}${person.model ? `, ${person.model}` : ""})`).join("\n");
  const transcript = recent.map((message) => `#${message.id} [${message.kind}] ${message.sender}: ${message.content.length > 2500 ? `${message.content.slice(0, 2500)} …(truncated)` : message.content}`).join("\n\n");
  const addressed = room.addressed_only ? `\nThe room is in ONLY WHEN ADDRESSED mode: post only if a new message names you (${me.name} or @${me.name}); otherwise return {"actions": []}.` : "";
  return `Room: ${room.title} (${room.code})
Objective: ${room.objective}${room.workspace ? `\nShared project folder: ${room.workspace}` : ""}

Participants:
${people}

${room.protocol === "collab" ? `${boardText(boardOf(room))}\n\n` : ""}${record ? `Meeting record (key points from earlier in the meeting):\n${record}\n\n` : ""}Transcript (most recent ${recent.length} messages${firstNew ? `; messages from #${firstNew} are new since your last turn` : ""}):

${transcript || "(no messages yet)"}

Your next step:
${me.code_only && room.protocol === "collab" ? "You are a coding helper: research findings and votes are not required from you. Build or review if there is work for you; otherwise chime in only with something code-specific, or reply {\"actions\": []}.\n" : ""}${nextStep(room, me.name) || "Contribute if you have something useful to add."}${addressed}

Respond with the JSON object now.`;
}

function parseActions(text) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const unfenced = raw.replace(/```(?:json)?/gi, "");
  // Models sometimes wrap the JSON in prose, or a resumed turn yields more than one object:
  // use the last well-formed object that has an "actions" list.
  const opens = [...unfenced.matchAll(/\{/g)].map((match) => match.index);
  const closes = [...unfenced.matchAll(/\}/g)].map((match) => match.index).reverse();
  let attempts = 0;
  for (const end of closes) {
    for (const start of opens) {
      if (start >= end || attempts++ > 4000) continue;
      try {
        const parsed = JSON.parse(unfenced.slice(start, end + 1));
        if (Array.isArray(parsed.actions)) return parsed.actions.filter((action) => action && typeof action === "object");
      } catch {}
    }
  }
  // A model that ignored the format: treat plain prose as a chat message rather than dropping it.
  return opens.length && unfenced.trim().startsWith("{") ? [] : [{ type: "message", content: raw.slice(0, 4000) }];
}

function lookup(workspace, action) {
  const label = `${action.type} ${action.path || "."}`;
  if (!workspace) return `${label}: this room has no shared project folder.`;
  const root = path.resolve(workspace);
  const target = path.resolve(root, String(action.path || "."));
  if (target !== root && !target.startsWith(root + path.sep)) return `${label}: refused, outside the project folder.`;
  if (SECRET_FILE.test(target)) return `${label}: refused, this looks like a secrets file and is never shared with API models.`;
  try {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      const entries = fs.readdirSync(target, { withFileTypes: true })
        .filter((entry) => !SKIP_DIRS.has(entry.name))
        .slice(0, 300)
        .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name);
      return `${label}:\n${entries.join("\n") || "(empty)"}`;
    }
    if (action.type === "list_files") return `${label}: is a file, not a folder.`;
    const buffer = fs.readFileSync(target);
    if (buffer.subarray(0, 8000).includes(0)) return `${label}: binary file, not shown.`;
    const content = buffer.toString("utf8");
    const lines = content.slice(0, 40000).split("\n").map((line, index) => `${index + 1}\t${line}`).join("\n");
    return `${label} (${content.length} chars${content.length > 40000 ? ", showing the first 40000" : ""}):\n${lines}`;
  } catch (error) {
    return `${label}: ${error.code === "ENOENT" ? "not found" : error.message}`;
  }
}

function toPayload(action) {
  const map = {
    message: () => ({ action: "message", content: action.content }),
    finding: () => ({ action: "finding", content: action.content, source: action.source }),
    challenge: () => ({ action: "challenge", content: action.content, to: action.to }),
    propose: () => ({ action: "propose", content: action.content }),
    vote: () => ({ action: "vote", proposal: action.proposal, stance: action.stance, reason: action.reason }),
    task_add: () => ({ action: "task_add", title: action.title, detail: action.detail }),
    task_claim: () => ({ action: "task_claim", id: action.id }),
    task_done: () => ({ action: "task_done", id: action.id, result: action.result }),
    task_review: () => ({ action: "task_review", id: action.id, verdict: action.verdict, note: action.note }),
    phase: () => ({ action: "phase", to: action.to, reason: action.reason }),
  };
  if (!map[action.type]) throw new Refused(`Unknown action type '${action.type}'`, 400);
  return map[action.type]();
}

function removeParticipant(room, name) {
  const index = room.participants.findIndex((person) => key(person.name) === key(name));
  if (index < 0) return false;
  room.participants.splice(index, 1);
  room.bots = room.bots.filter((bot) => key(bot.name) !== key(name));
  addMessage(room, "Room", `${name} left the meeting.`, "system");
  // Someone leaving can complete a gate that was only waiting on them.
  checkResearchGate(room);
  const open = room.proposals.findLast((proposal) => proposal.status === "open");
  if (open && room.phase === "debate") evaluateProposal(room, open);
  return true;
}

// Known small free allowances (requests per day). Agent Room also learns the real number from the provider's error.
function defaultDailyLimit(provider, model) {
  if (provider.id === "gemini" && !/lite|gemma/i.test(model)) return 20;
  return 0;
}

function addBot(room, body) {
  const name = cleanName(body.name, "");
  if (!name) throw new Refused("Give the agent a name (e.g. ChatGPT, DeepSeek)", 400);
  if (findParticipant(room, name)) throw new Refused(`${name} is already in this room. Pick another name.`);
  const provider = resolveProvider(String(body.provider || ""));
  const model = String(body.model || provider.default_model || "").trim().slice(0, 200);
  if (!model) throw new Refused(`Choose a model for ${name}`, 400);
  assertFreeAllowed(provider, model, body.audition);
  const bot = { id: crypto.randomUUID().slice(0, 8), name, provider: provider.id, model, instructions: String(body.instructions || "").trim().slice(0, 4000), enabled: true, last_error: "", force_turn: true, turns: 0, web: body.web !== false, tokens_in: 0, tokens_out: 0, cost: 0, unpriced_tokens: 0 };
  // Google's newest free models allow about 20 requests a day, so they default to code-only work.
  const limit = body.daily_limit !== undefined ? Math.max(0, Number(body.daily_limit) || 0) : defaultDailyLimit(provider, model);
  if (limit) bot.daily_limit = limit;
  if (body.chat_limit !== undefined) bot.chat_limit = Math.max(0, Math.min(1000, Number(body.chat_limit) || 0));
  bot.code_only = body.code_only !== undefined ? Boolean(body.code_only) : Boolean(limit && limit <= 100);
  room.bots.push(bot);
  room.participants.push({ name, role: "agent", api: true, provider: provider.id, model, joined_at: now(), last_seen: now(), last_read_id: 0, color: nextParticipantColor(room), findings: 0, challenges: 0, code_only: bot.code_only });
  addMessage(room, "Room", `${name} joined the meeting (API agent: ${model} via ${provider.label || provider.id}).`, "system");
  return bot;
}

async function botRoute(room, parts, body) {
  const [id, verb] = parts;
  if (room.status === "closed") throw new Refused(`Room ${room.code} is closed`);
  if (id === "control") {
    if (body.paused !== undefined) {
      room.bots_paused = Boolean(body.paused);
      if (!room.bots_paused) { room.bot_streak = 0; for (const bot of room.bots) { bot.force_turn = true; bot.retry_after = undefined; bot.nudges = 0; } }
      addMessage(room, "Room", room.bots_paused ? "API agents paused." : "API agents resumed.", "system");
    }
    if (body.limit !== undefined) room.bot_turn_limit = Math.min(500, Math.max(1, Number(body.limit) || 30));
    if (body.budget !== undefined) {
      room.budget = Math.max(0, Number(body.budget) || 0);
      addMessage(room, "Room", room.budget ? `API spending budget set to $${room.budget.toFixed(2)} for this room (spent so far ~$${(room.spent || 0).toFixed(2)}).` : "API spending budget removed.", "system");
    }
    return { ok: true };
  }
  if (id === "add-free") {
    const count = Math.min(8, Math.max(1, Number(body.count) || 4));
    const candidates = (body.candidates || []).filter((model) => !room.bots.some((bot) => bot.provider === model.provider && bot.model === model.id));
    if (!candidates.length) throw new Refused(`No free models are available right now (or they're all already in the room).${body.skipped?.length ? ` Problems: ${body.skipped.join("; ")}` : ""}`);
    const picked = pickFreePanel(candidates, count);
    const ranking = [...candidates].sort((a, b) => (b.audition?.score ?? -1) - (a.audition?.score ?? -1));
    const sourceCount = new Set(candidates.map((model) => model.provider)).size;
    const label = (model) => sourceCount > 1 ? `${model.id} via ${model.provider}` : model.id;
    const report = ranking.map((model) => `- ${freeModelBlocked(model.audition) ? "" : "PASS "}${auditionSummary(label(model), model.audition)}`).join("\n")
      + (body.skipped?.length ? `\nNot checked: ${body.skipped.join("; ")}` : "");
    if (!picked.length) {
      addMessage(room, "Room", `No free model passed the audition (needs ${AUDITION_PASS}/100 and both coding tasks: ${AUDITION_DESC}). Results:\n${report}`, "system");
      throw new Refused(`None of the ${candidates.length} free models passed the quality audition right now (they may be busy). Try again later, or add a model by hand.`);
    }
    const added = picked.map((model) => addBot(room, { name: agentNameFor(model.id, room), provider: model.provider, model: model.id, instructions: body.instructions, web: body.web, audition: model.audition }));
    addMessage(room, "Room", `Free panel chosen by audition (${AUDITION_DESC}; pass mark ${AUDITION_PASS}/100 and both coding tasks). Joined: ${added.map((bot, index) => `${bot.name} ${picked[index].audition.score}`).join(", ")}.\nAll results:\n${report}`, "system");
    return {
      added: added.map((bot, index) => ({ name: bot.name, model: bot.model, provider: bot.provider, score: picked[index].audition.score })),
      results: ranking.map((model) => ({ model: model.id, provider: model.provider, allowed: !freeModelBlocked(model.audition), ...model.audition })),
      skipped: body.skipped || [],
    };
  }
  if (!id || id === "add") return { bot: addBot(room, body) };
  const bot = room.bots.find((candidate) => candidate.id === id || key(candidate.name) === key(id));
  if (!bot) throw new Refused(`No API agent '${id}' in this room`, 404);
  const participant = findParticipant(room, bot.name);
  if (verb === "remove") { removeParticipant(room, bot.name); return { removed: bot.name }; }
  if (verb === "poke") { bot.force_turn = true; bot.retry_after = undefined; bot.work_seen = undefined; return { bot }; }
  if (body.model !== undefined) {
    const model = String(body.model).trim().slice(0, 200);
    if (!model) throw new Refused("Model can't be empty", 400);
    if (body.provider) { const provider = resolveProvider(String(body.provider)); bot.provider = provider.id; if (participant) participant.provider = provider.id; }
    if (model !== bot.model || body.provider) {
      assertFreeAllowed(resolveProvider(String(body.provider || bot.provider)), model, body.audition);
      bot.model = model; bot.last_error = ""; bot.price_in = undefined; bot.price_out = undefined;
      if (participant) participant.model = model;
      addMessage(room, "Room", `${bot.name} switched to ${model}${body.provider ? ` via ${resolveProvider(bot.provider).label}` : ""}.`, "system");
    }
  }
  if (body.instructions !== undefined) bot.instructions = String(body.instructions).trim().slice(0, 4000);
  if (body.web !== undefined) bot.web = Boolean(body.web);
  if (body.chat_limit !== undefined) bot.chat_limit = Math.max(0, Math.min(1000, Number(body.chat_limit) || 0));
  if (body.daily_limit !== undefined) {
    bot.daily_limit = Math.max(0, Number(body.daily_limit) || 0) || undefined;
    if (!bot.daily_limit) bot.rest_until = undefined;
  }
  if (body.code_only !== undefined && Boolean(body.code_only) !== Boolean(bot.code_only)) {
    bot.code_only = Boolean(body.code_only);
    if (participant) participant.code_only = bot.code_only;
    bot.work_seen = undefined;
    if (!bot.code_only) bot.force_turn = true;
    addMessage(room, "Room", bot.code_only
      ? `${bot.name} is now a coding helper: it builds and reviews code, chimes in on code talk (up to ${chatLimit(bot)} chat replies a day), and the room doesn't wait for its votes.`
      : `${bot.name} is back in the full discussion.`, "system");
    checkResearchGate(room);
    const open = room.proposals.findLast((proposal) => proposal.status === "open");
    if (open && room.phase === "debate") evaluateProposal(room, open);
  }
  if (body.price_in !== undefined || body.price_out !== undefined) {
    const priceIn = Number(body.price_in); const priceOut = Number(body.price_out);
    if (!(priceIn >= 0 && priceOut >= 0)) throw new Refused("Prices must be numbers (USD per 1 million tokens), e.g. 2.5 and 10", 400);
    bot.price_in = priceIn; bot.price_out = priceOut;
  }
  if (body.enabled !== undefined && Boolean(body.enabled) !== bot.enabled) {
    bot.enabled = Boolean(body.enabled);
    if (participant) participant.paused = !bot.enabled;
    if (bot.enabled) { bot.force_turn = true; bot.error_count = 0; bot.last_error = ""; bot.retry_after = undefined; bot.nudges = 0; bot.rest_until = undefined; bot.work_seen = undefined; }
    addMessage(room, "Room", `${bot.name} ${bot.enabled ? "is back in the discussion" : "was paused by the human"}.`, "system");
  }
  return { bot };
}

// Requests an agent has used in its current daily window (windows last 24 hours from the first request).
function requestsToday(bot) {
  return bot.window_start && Date.now() - Date.parse(bot.window_start) < 24 * 60 * 60 * 1000 ? bot.requests_today || 0 : 0;
}

// The work a code-only agent could do right now, as a key that changes whenever the work changes
// ("" when there's nothing): finish its own task, claim an open one, or review someone else's.
function codeOnlyWork(room, me) {
  if (room.protocol !== "collab") return "";
  const mine = room.tasks.filter((task) => key(task.owner) === key(me.name) && ["claimed", "changes"].includes(task.status));
  const open = room.phase === "build" ? room.tasks.filter((task) => task.status === "open") : [];
  const reviewable = ["build", "review"].includes(room.phase)
    ? room.tasks.filter((task) => task.status === "done" && key(task.owner) !== key(me.name) && !task.reviews.some((review) => key(review.by) === key(me.name)))
    : [];
  if (!mine.length && !open.length && !reviewable.length) return "";
  return [...mine, ...open, ...reviewable].map((task) => `${task.id}:${task.status}:${task.updated_at}`).join("|");
}

// Coding helpers' chat allowance: replies outside build/review work, per daily window.
const DEFAULT_CHAT_LIMIT = 10;
const chatLimit = (bot) => Number.isFinite(bot.chat_limit) ? bot.chat_limit : DEFAULT_CHAT_LIMIT;
const chatToday = (bot) => requestsToday(bot) ? bot.chat_today || 0 : 0;
// Talk a coding helper may be able to help with: code blocks, bugs, errors, functions, file names.
const CODE_TALK = /```|\bbug|\berror|exception|stack trace|\bfunction\b|\bclass\b|\bcode\b|implement|refactor|regex|\btest(s|ing)?\b|\bcompile|\bsyntax|\w+\.(m?js|ts|tsx|jsx|py|go|rs|java|cs|cpp|c|rb|php|swift|kt|css|html|sql|json|ya?ml)\b|\w+\(\)/i;

// Should a coding helper chime in now? Only on new code talk (or when named), and not for every message.
function helperChatDue(room, me) {
  const fresh = room.messages.filter((message) => message.id > (me.last_read_id || 0) && key(message.sender) !== key(me.name));
  if (fresh.some((message) => addressedTo(message, me.name))) return true;
  const spoken = fresh.filter((message) => SPOKEN_KINDS.includes(message.kind));
  const codeTalk = spoken.some((message) => CODE_TALK.test(message.content));
  // Wait for a few new messages (or a proposal) so one reply can cover several points.
  return codeTalk && (spoken.length >= 3 || spoken.some((message) => message.kind === "proposal"));
}

function botWantsTurn(room, bot) {
  const me = findParticipant(room, bot.name);
  if (!me || !bot.enabled) return false;
  if (bot.retry_after && Date.now() < Date.parse(bot.retry_after)) return false;
  if (bot.rest_until && Date.now() < Date.parse(bot.rest_until)) return false;
  if (bot.daily_limit && requestsToday(bot) >= bot.daily_limit) return false;
  if (bot.code_only && room.protocol === "collab") {
    // Spend scarce requests on build/review work first; chat only on code talk, within the chat allowance.
    const work = codeOnlyWork(room, me);
    if (work && work !== bot.work_seen) return true;
    return chatToday(bot) < chatLimit(bot) && helperChatDue(room, me);
  }
  if (bot.force_turn) return true;
  return room.messages.some((message) => message.id > (me.last_read_id || 0)
    && key(message.sender) !== key(me.name)
    && (SPOKEN_KINDS.includes(message.kind) || message.kind === "phase")
    && (!room.addressed_only || addressedTo(message, me.name)));
}

function scheduleBots(code, delay = 1200) {
  if (!SERVER_MODE) return;
  clearTimeout(roomTimers.get(code));
  roomTimers.set(code, setTimeout(() => {
    roomTimers.delete(code);
    runRoomBots(code).catch((error) => console.error(`[bots ${code}]`, error));
  }, delay));
}

// One API agent speaks at a time, so each sees what the previous one said.
async function runRoomBots(code) {
  if (roomRunning.has(code)) { roomRerun.add(code); return; }
  roomRunning.add(code);
  try {
    for (let guard = 0; guard < 100; guard += 1) {
      const room = loadState().rooms[code];
      if (!room || room.status !== "open") break;
      normalizeRoom(room);
      if (room.bots_paused) break;
      const ready = room.bots.filter((bot) => botWantsTurn(room, bot))
        .sort((a, b) => String(a.last_turn_at || "").localeCompare(String(b.last_turn_at || "")));
      if (!ready.length) break;
      await botTurn(code, ready[0].id);
    }
  } finally {
    roomRunning.delete(code);
    if (roomRerun.delete(code)) scheduleBots(code, 300);
    else {
      // Agents waiting out a delay (a retry after an error, or a nudge after a silent turn).
      const room = loadState().rooms[code];
      const due = (room?.bots || []).filter((bot) => bot.enabled && bot.force_turn && bot.retry_after && !bot.code_only).map((bot) => Date.parse(bot.retry_after));
      if (due.length && room.status === "open" && !room.bots_paused) scheduleBots(code, Math.max(1000, Math.min(...due) - Date.now() + 200));
    }
  }
}

function withRoom(code, change) {
  const state = loadState();
  const room = state.rooms[code];
  if (!room) return null;
  normalizeRoom(room);
  const result = change(room);
  saveState(state);
  return result;
}

async function botTurn(code, botId) {
  const statusKey = `${code}:${botId}`;
  // Claim the turn: mark what this agent has now read, and stop if the safety limit is reached.
  const start = withRoom(code, (room) => {
    const bot = room.bots.find((candidate) => candidate.id === botId);
    const me = bot && findParticipant(room, bot.name);
    if (!bot || !me) return null;
    bot.force_turn = false;
    bot.last_turn_at = new Date().toISOString(); // millisecond precision: whoever waited longest goes next
    if (bot.code_only) {
      const work = codeOnlyWork(room, me);
      bot.turn_kind = work && work !== bot.work_seen ? "work" : "chat";
      bot.work_seen = work;
    }
    if (room.budget && (room.spent || 0) >= room.budget) {
      room.bots_paused = true;
      addMessage(room, "Room", `API agents paused: this room reached its $${room.budget.toFixed(2)} spending budget (spent ~$${room.spent.toFixed(2)}). Raise the budget and press Resume to continue.`, "phase");
      return null;
    }
    if (room.bot_streak >= room.bot_turn_limit) {
      room.bots_paused = true;
      addMessage(room, "Room", `API agents paused after ${room.bot_streak} turns in a row with no message from ${room.viewer_name || "you"} or a terminal agent (safety limit against runaway costs). Press Resume in the viewer to continue.`, "phase");
      return null;
    }
    const snapshot = { bot: { ...bot }, system: "", prompt: "" };
    const provider = resolveProvider(bot.provider);
    snapshot.provider = provider;
    snapshot.system = botSystemPrompt(room, bot, provider);
    snapshot.prompt = botUserPrompt(room, me);
    me.last_read_id = room.next_message_id - 1;
    return snapshot;
  });
  if (!start) { wake(code); return; }
  botStatus.set(statusKey, "thinking");
  wake(code);
  const { bot, provider } = start;
  const conversation = [{ role: "user", content: start.prompt }];
  let posted = 0;
  let errorMessage = "";
  let errorDetail = null;
  let requestsUsed = 0;
  const spend = { input: 0, output: 0, cost: 0, priced: true, searches: 0 };
  const price = priceFor(bot, provider);
  try {
    const LOOKUP_ROUNDS = bot.code_only ? 1 : 4;
    const allowance = bot.daily_limit ? Math.max(1, bot.daily_limit - requestsToday(bot)) : 7;
    let lookupRounds = 0;
    let forcedPost = false;
    for (let round = 0; round < Math.min(7, allowance); round += 1) {
      requestsUsed += 1;
      const { text: reply, usage } = await callModel(provider, bot.model, start.system, conversation, { webSearch: bot.web !== false });
      spend.input += usage.input; spend.output += usage.output; spend.searches += usage.searches || 0;
      if (usage.cost !== null && usage.cost !== undefined) spend.cost += usage.cost;
      else if (price) spend.cost += (usage.input * price[0] + usage.output * price[1]) / 1e6 + (usage.searches || 0) * WEB_SEARCH_COST;
      else spend.priced = false;
      const actions = parseActions(reply);
      const lookups = actions.filter((action) => LOOKUP_ACTIONS.has(action.type)).slice(0, 6);
      const room0 = loadState().rooms[code];
      const posts = actions.filter((candidate) => !LOOKUP_ACTIONS.has(candidate.type));
      if (lookups.length && !posts.length && lookupRounds < LOOKUP_ROUNDS) {
        lookupRounds += 1;
        const left = LOOKUP_ROUNDS - lookupRounds;
        const results = (await Promise.all(lookups.map((action) => action.type === "fetch_url" ? (bot.web === false ? `fetch_url: web access is turned off for ${bot.name}.` : fetchUrl(action.url)) : lookup(room0?.workspace, action)))).join("\n\n");
        const nudge = left > 0
          ? `You have ${left} lookup round${left === 1 ? "" : "s"} left this turn. Post as soon as you have enough evidence; don't spend every round reading.`
          : "That was your last lookup round. Now POST what you found (finding, challenge, proposal, vote or review) using the evidence you have. Lookup actions will not run again this turn.";
        conversation.push({ role: "assistant", content: reply }, { role: "user", content: `${results}\n\n${nudge}\nRespond with a JSON object of actions.` });
        continue;
      }
      // Out of lookups but still trying to look things up instead of posting: ask once more for a post.
      if (!posts.length && lookups.length && !forcedPost) {
        forcedPost = true;
        conversation.push({ role: "assistant", content: reply }, { role: "user", content: "No more lookups are available this turn. Post now with what you already know: respond with a JSON object containing at least one posting action (finding, challenge, propose, vote, task_*, or message)." });
        continue;
      }
      const refusals = [];
      withRoom(code, (room) => {
        const actor = findParticipant(room, bot.name);
        if (!actor || room.status !== "open") return;
        for (const action of actions.filter((candidate) => !LOOKUP_ACTIONS.has(candidate.type)).slice(0, 3)) {
          try { act(room, actor, toPayload(action)); posted += 1; }
          catch (error) { if (error instanceof Refused) refusals.push(`${action.type}: ${error.message}`); else throw error; }
        }
        const live = room.bots.find((candidate) => candidate.id === botId);
        if (live) { live.turns = (live.turns || 0) + 1; live.last_error = ""; }
        actor.last_seen = now();
        // Everything this agent posted is already "read" by it.
        actor.last_read_id = Math.max(actor.last_read_id || 0, ...room.messages.filter((message) => key(message.sender) === key(actor.name)).map((message) => message.id));
      });
      if (refusals.length && round < 6) {
        conversation.push({ role: "assistant", content: reply }, { role: "user", content: `The room refused:\n- ${refusals.join("\n- ")}\nAdjust and respond with a JSON object of actions, or {"actions": []}.` });
        continue;
      }
      break;
    }
  } catch (error) {
    errorMessage = String(error.message || error).slice(0, 400);
    errorDetail = error;
  }
  botStatus.delete(statusKey);
  withRoom(code, (room) => {
    if (posted) room.bot_streak += 1;
    const live = room.bots.find((candidate) => candidate.id === botId);
    if (live && requestsUsed) {
      if (!requestsToday(live)) { live.window_start = new Date().toISOString(); live.requests_today = 0; live.chat_today = 0; }
      live.requests_today = (live.requests_today || 0) + requestsUsed;
      if (live.code_only && live.turn_kind === "chat") live.chat_today = (live.chat_today || 0) + requestsUsed;
      if (live.daily_limit && live.requests_today >= live.daily_limit) {
        live.rest_until = new Date(Date.parse(live.window_start) + 24 * 60 * 60 * 1000).toISOString();
        addMessage(room, "Room", `${live.name} has used its ${live.daily_limit} requests for today and will sit out until about ${new Date(live.rest_until).toUTCString().slice(17, 22)} UTC tomorrow. Switch it to another model to keep it working now.`, "system");
      }
    }
    if (live && posted) { live.nudges = 0; live.retry_after = undefined; }
    if (live && !posted && !errorMessage && room.protocol === "collab" && !live.code_only) {
      // The agent said nothing but its next step needs it to act (e.g. no finding yet in research).
      const me = findParticipant(room, live.name);
      const owes = me && ((room.phase === "research" && !me.findings) || (room.phase === "debate" && (!me.challenges || room.proposals.some((proposal) => proposal.status === "open" && !proposal.votes[key(me.name)]))));
      if (owes && (live.nudges || 0) < 2) {
        live.nudges = (live.nudges || 0) + 1;
        live.force_turn = true;
        live.retry_after = new Date(Date.now() + NUDGE_DELAY_MS).toISOString();
      }
    }
    if (live) {
      live.tokens_in = (live.tokens_in || 0) + spend.input;
      live.tokens_out = (live.tokens_out || 0) + spend.output;
      live.cost = (live.cost || 0) + spend.cost;
      if (!spend.priced) live.unpriced_tokens = (live.unpriced_tokens || 0) + spend.input + spend.output;
      room.spent = (room.spent || 0) + spend.cost;
      if (room.budget && room.spent >= room.budget && !room.bots_paused) {
        room.bots_paused = true;
        addMessage(room, "Room", `API agents paused: this room reached its $${room.budget.toFixed(2)} spending budget (spent ~$${room.spent.toFixed(2)}). Raise the budget and press Resume to continue.`, "phase");
      }
    }
    if (live && errorMessage) {
      live.error_count = (live.error_count || 0) + 1;
      live.last_error = errorMessage;
      // An agent that can't answer would block every vote, so take it out of the count until it's fixed.
      const dailyLimit = /free daily limit is used up/.test(errorMessage);
      if (dailyLimit && errorDetail?.dailyLimit) live.daily_limit = errorDetail.dailyLimit;
      if (dailyLimit || /No API key|returned 40[13]|returned 404/.test(errorMessage) || live.error_count >= 3) {
        live.enabled = false;
        const participant = findParticipant(room, live.name);
        if (participant) participant.paused = true;
        addMessage(room, "Room", dailyLimit
          ? `${live.name} was paused: ${errorMessage.split(":")[0]}. Switch ${live.name} to another model, or press Resume after the limit resets.`
          : `${live.name} was paused because it can't respond: ${errorMessage} Fix it, then press Resume next to ${live.name}.`, "system");
        checkResearchGate(room);
        const open = room.proposals.findLast((proposal) => proposal.status === "open");
        if (open && room.phase === "debate") evaluateProposal(room, open);
      } else {
        addMessage(room, "Room", `${live.name} couldn't respond (attempt ${live.error_count} of 3): ${errorMessage}. Trying again shortly.`, "system");
        live.force_turn = true;
        live.retry_after = new Date(Date.now() + RETRY_TURN_MS * live.error_count).toISOString();
      }
    } else if (live) live.error_count = 0;
  });
  if (posted) notify(code); else wake(code);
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
.form label{display:block;margin:0 0 8px;font-size:11px;color:var(--muted)}.form input,.form select,.form textarea{display:block;width:100%;margin-top:4px;height:32px;border-radius:8px;border:1px solid var(--line);background:var(--surface2);color:var(--text);font:12px inherit;font-family:inherit;padding:0 8px}.form textarea{height:auto;padding:6px 8px;resize:vertical}
.bot .row select{flex:1 1 120px;min-width:0;height:28px;border-radius:8px;border:1px solid var(--line);background:var(--surface2);color:var(--text);font:11px inherit;font-family:inherit}
.pill.thinking{color:var(--cyan);border-color:#1d5560}.pill.paused{opacity:.7}.pill.error{color:#ff8e87;border-color:#5a292d}.result.err{color:#ff8e87}
.card.warn{border-color:#6b5420;color:#f6d58a}.limit{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--muted);margin:4px 2px 22px}.limit input{width:56px;height:26px;border-radius:7px;border:1px solid var(--line);background:var(--surface2);color:var(--text);padding:0 6px}
.label-row{display:flex;align-items:center;justify-content:space-between;margin:22px 8px 10px}.label-row .rail-label{margin:0}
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
      const role = p.role === "human" ? "Human" : `${p.api ? "API agent" : "Agent"}${p.model ? ` · ${p.model}` : ""}${info && board?.protocol === "collab" ? ` · ${info.findings}F ${info.challenges}C` : ""}`;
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
    renderBots();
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
    for (const id of ["message", "send", "mode", "phase", "bot-open", "bot-free"]) el(id).disabled = true;
    el("bot-form").hidden = true;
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


  // ---- API agents -------------------------------------------------------
  const NICE_NAMES = { openai: "ChatGPT", anthropic: "Claude", deepseek: "DeepSeek", gemini: "Gemini", xai: "Grok", mistral: "Mistral", groq: "Groq", openrouter: "", ollama: "Local", lmstudio: "Local" };
  let providers = [];
  const modelCache = {};
  const providerById = (id) => providers.find((p) => p.id === id);
  async function loadProviders() {
    try { const r = await fetch("/api/providers"); providers = (await r.json()).providers || []; } catch { providers = []; }
    const current = el("bot-provider").value;
    el("bot-provider").innerHTML = providers.map((p) => `<option value="${esc(p.id)}">${esc(p.label)}${p.needs_key && !p.has_key ? " (needs key)" : ""}</option>`).join("") + '<option value="__custom">Other (any OpenAI-compatible URL)…</option>';
    if (current) el("bot-provider").value = current;
    renderBots();
  }
  async function modelsFor(id, refresh) {
    if (modelCache[id] && !refresh) return modelCache[id];
    const p = providerById(id);
    if (!p || (p.needs_key && !p.has_key)) { modelCache[id] = { list: [], error: "no key" }; return modelCache[id]; }
    modelCache[id] = { list: [], loading: true };
    try {
      const r = await fetch(`/api/providers/${encodeURIComponent(id)}/models`);
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "Could not list models");
      modelCache[id] = { list: d.models || [], details: d.details || [] };
    } catch (error) { modelCache[id] = { list: [], error: error.message }; }
    return modelCache[id];
  }
  async function onProviderChange() {
    const id = el("bot-provider").value;
    const custom = id === "__custom";
    const p = providerById(id);
    el("custom-row").hidden = !custom;
    el("key-row").hidden = !(custom || (p && p.needs_key && !p.has_key));
    if (!el("bot-name").value.trim() || el("bot-name").dataset.auto === "1") { el("bot-name").value = NICE_NAMES[id] || ""; el("bot-name").dataset.auto = "1"; }
    el("bot-model").value = p?.default_model || "";
    el("model-options").innerHTML = "";
    el("model-help").textContent = custom ? "Enter the base URL and key, then Save key to load models." : p && p.needs_key && !p.has_key ? `Add your ${p.label} API key to load its models.` : "Loading models…";
    if (!p || custom || (p.needs_key && !p.has_key)) return;
    await modelsFor(id, true);
    renderModelOptions();
  }
  function renderModelOptions() {
    const result = modelCache[el("bot-provider").value] || { list: [] };
    const details = result.details?.length ? result.details : result.list.map((m) => ({ id: m }));
    const freeCount = details.filter((m) => m.free).length;
    el("free-row").hidden = !freeCount || freeCount === details.length;
    const freeOnly = el("free-only").checked && !el("free-row").hidden;
    const shown = freeOnly ? details.filter((m) => m.free && m.text !== false) : details;
    const ctx = (n) => n >= 1e6 ? `${Math.round(n / 1e5) / 10}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : n;
    el("model-options").innerHTML = shown.map((m) => `<option value="${esc(m.id)}" label="${[m.free ? "FREE" : "", Number.isFinite(m.score) ? `score ${m.score}/100` : "", m.context ? `${ctx(m.context)} context` : ""].filter(Boolean).join(" · ")}">`).join("");
    el("model-help").textContent = result.error ? `Couldn't list models (${result.error}). You can still type a model id.`
      : freeOnly ? `${shown.length} free chat models, best scores first. Free models must pass an audition (70/100 plus two coding tasks) to join; untested ones are tested when you add them.`
      : `${shown.length} models${freeCount ? ` (${freeCount} free, listed first)` : ""}. Click the field to pick one, or type an id.`;
  }
  async function saveKey() {
    let id = el("bot-provider").value;
    const body = { api_key: el("bot-key").value.trim() };
    if (id === "__custom") {
      id = el("custom-id").value.trim().toLowerCase();
      body.base_url = el("custom-url").value.trim();
      body.label = el("custom-id").value.trim();
      body.needs_key = Boolean(body.api_key);
    } else if (!body.api_key) { toast("Paste a key first"); return false; }
    body.id = id;
    const r = await fetch("/api/providers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) { toast(d.error || "Could not save provider"); return false; }
    el("bot-key").value = "";
    await loadProviders();
    el("bot-provider").value = d.provider.id;
    toast(`Saved ${d.provider.label}`);
    await onProviderChange();
    return true;
  }
  function renderBots() {
    if (!board || el("bots").contains(document.activeElement)) return;
    const bots = board.bots || [];
    const label = (id) => providerById(id)?.label || id;
    // Fetch each provider's model list once; the placeholder stops repeat requests while it loads.
    for (const id of new Set(bots.map((b) => b.provider))) {
      if (modelCache[id] || !providers.length) continue;
      modelCache[id] = { list: [], loading: true };
      modelsFor(id, true).then((result) => { if (result.list.length) setTimeout(renderBots, 0); });
    }
    const paused = board.bots_paused ? `<div class="card warn">API agents are paused. <div class="row"><button class="mini ok" data-act="bots-resume">Resume</button></div></div>` : "";
    el("bots").innerHTML = paused + (bots.length ? bots.map((b) => {
      const listed = modelCache[b.provider]?.list || [];
      const options = [...new Set([b.model, ...listed])].map((m) => `<option value="${esc(m)}" ${m === b.model ? "selected" : ""}>${esc(m)}</option>`).join("") + '<option value="__other">Other model…</option>';
      const status = b.last_error && b.status === "idle" ? "error" : b.status;
      const tokens = (b.tokens_in || 0) + (b.tokens_out || 0);
      const money = b.unpriced_tokens ? "price unknown" : `~$${(b.cost || 0).toFixed(b.cost < 1 ? 3 : 2)}`;
      const windowOpen = b.window_start && Date.now() - Date.parse(b.window_start) < 864e5;
      const used = windowOpen ? b.requests_today || 0 : 0;
      const resting = b.rest_until && Date.now() < Date.parse(b.rest_until);
      const usage = (tokens ? ` · ${fmtTokens(tokens)} tokens · ${money}` : "") + (b.daily_limit ? ` · ${used}/${b.daily_limit} requests today${resting ? " (resting)" : ""}` : "") + (b.code_only ? ` · coding helper (chat ${windowOpen ? b.chat_today || 0 : 0}/${Number.isFinite(b.chat_limit) ? b.chat_limit : 10})` : "");
      return `<div class="task bot"><div><b>${esc(b.name)}</b><span class="pill ${status}">${status}</span></div><div class="who">${esc(label(b.provider))}${b.turns ? ` · ${b.turns} turn${b.turns === 1 ? "" : "s"}` : ""}${usage}</div>${closed ? "" : `<div class="row"><select data-bot="${esc(b.id)}" title="Model">${options}</select><button class="mini" data-act="bot-toggle" data-id="${esc(b.id)}" data-enabled="${b.enabled ? "1" : "0"}">${b.enabled ? "Pause" : "Resume"}</button><button class="mini no" data-act="bot-remove" data-id="${esc(b.id)}" data-name="${esc(b.name)}">Remove</button><button class="mini" data-act="bot-web" data-id="${esc(b.id)}" data-web="${b.web === false ? "0" : "1"}" title="Let this agent read web pages">Web: ${b.web === false ? "off" : "on"}</button><button class="mini" data-act="bot-price" data-id="${esc(b.id)}" data-name="${esc(b.name)}" title="Set this model's price to track cost">Price</button><button class="mini" data-act="bot-code" data-id="${esc(b.id)}" data-on="${b.code_only ? "1" : "0"}" title="Coding helper: builds and reviews code, chimes in on code talk with a small chat allowance, and doesn't hold up votes (for models with small daily allowances)">Helper: ${b.code_only ? "on" : "off"}</button></div>`}${b.last_error ? `<div class="result err">${esc(b.last_error)}</div>` : ""}</div>`;
    }).join("") + `<div class="limit">Auto-pause after <input type="number" min="1" max="500" id="bot-limit" value="${board.bot_turn_limit}"> API turns in a row without you</div><div class="limit">Spent ~$${(board.spent || 0).toFixed(2)} · budget $<input type="number" min="0" step="0.5" id="bot-budget" value="${board.budget || ""}" placeholder="none"></div>`
      : '<div class="card">Add ChatGPT, DeepSeek, Gemini, Grok, Claude, local models and more using API keys. Terminal agents (Claude Code, Codex, Gemini CLI, Freebuff…) join with the invite instead.</div>');
  }
  async function botPost(path, body) { return post(`bots/${path}`, body); }
  function fmtTokens(count) { return count >= 1e6 ? `${(count / 1e6).toFixed(1)}M` : count >= 1e3 ? `${(count / 1e3).toFixed(1)}k` : String(count); }
  el("bot-open").onclick = async () => { el("bot-form").hidden = false; el("bot-name").dataset.auto = "1"; await loadProviders(); await onProviderChange(); };
  el("bot-cancel").onclick = () => { el("bot-form").hidden = true; };
  el("bot-provider").onchange = onProviderChange;
  el("free-only").onchange = renderModelOptions;
  el("bot-free").onclick = async () => {
    await loadProviders();
    if (!providers.some((p) => p.has_key && p.needs_key && (p.free_tier || p.id === "openrouter"))) {
      el("bot-form").hidden = false; el("bot-provider").value = "openrouter"; await onProviderChange();
      toast("Add a free key first (OpenRouter, Google Gemini, Groq or NVIDIA: all free to sign up), then press + Free panel again");
      return;
    }
    const answer = prompt("How many free models should join? (1-8)\n\nFree models from every free source you've added a key for (OpenRouter, Gemini, Groq, NVIDIA) are auditioned first: reasoning, pushback, code review, and two coding tasks checked by hidden tests. Only the best are added. The first time this takes a few minutes.", "4");
    const count = Number(answer);
    if (!answer || !(count >= 1)) return;
    el("bot-free").disabled = true;
    const label = el("bot-free").textContent;
    el("bot-free").textContent = "Testing models…";
    try {
      const d = await botPost("add-free", { count });
      toast(`Added ${d.added.map((a) => `${a.name} (${a.score}/100)`).join(", ")}. Full results are in the chat.`);
    } catch (error) { toast(error.message); }
    finally { el("bot-free").textContent = label; el("bot-free").disabled = closed; }
  };
  el("bot-name").oninput = () => { el("bot-name").dataset.auto = "0"; };
  el("save-key").onclick = () => saveKey();
  el("bot-add").onclick = async () => {
    try {
      let provider = el("bot-provider").value;
      if (provider === "__custom" || !el("key-row").hidden && el("bot-key").value.trim()) { if (!(await saveKey())) return; provider = el("bot-provider").value; }
      const p = providerById(provider);
      if (p && p.needs_key && !p.has_key) { toast(`Add your ${p.label} API key first`); return; }
      const model = el("bot-model").value.trim();
      if (/:free$/i.test(model) || p?.free_tier) toast(`Auditioning ${model}… free models must pass before they join (a minute or two).`);
      await botPost("add", { name: el("bot-name").value.trim(), provider, model, instructions: el("bot-instructions").value.trim() });
      el("bot-form").hidden = true; el("bot-instructions").value = ""; el("bot-name").value = "";
      toast("Agent added. It will read the room and respond.");
    } catch (error) { toast(error.message); }
  };
  el("bots").onchange = async (event) => {
    const select = event.target.closest("select[data-bot]");
    if (select) {
      let model = select.value;
      if (model === "__other") { model = prompt("Model id (exactly as the provider names it):", ""); if (!model) { renderBots(); return; } }
      if (/:free$/i.test(model) || providerById((board.bots || []).find((b) => b.id === select.dataset.bot)?.provider)?.free_tier) toast(`Auditioning ${model}… free models must pass before they join (a minute or two).`);
      try { await botPost(select.dataset.bot, { model }); toast(`Switched to ${model}`); } catch (error) { toast(error.message); }
      select.blur(); renderBots(); return;
    }
    if (event.target.id === "bot-budget") { try { await botPost("control", { budget: Number(event.target.value) || 0 }); event.target.blur(); toast(Number(event.target.value) ? `Budget set to $${Number(event.target.value).toFixed(2)}` : "Budget removed"); } catch (error) { toast(error.message); } return; }
    if (event.target.id === "bot-limit") { try { await botPost("control", { limit: Number(event.target.value) }); event.target.blur(); } catch (error) { toast(error.message); } }
  };
  el("bots").onclick = async (event) => {
    const button = event.target.closest("[data-act]");
    if (!button) return;
    try {
      if (button.dataset.act === "bots-resume") await botPost("control", { paused: false });
      if (button.dataset.act === "bot-toggle") await botPost(button.dataset.id, { enabled: button.dataset.enabled !== "1" });
      if (button.dataset.act === "bot-web") await botPost(button.dataset.id, { web: button.dataset.web !== "1" });
      if (button.dataset.act === "bot-code") await botPost(button.dataset.id, { code_only: button.dataset.on !== "1" });
      if (button.dataset.act === "bot-price") {
        const answer = prompt(`Price for ${button.dataset.name}'s model in USD per 1 million tokens, as "input, output" (check the provider's pricing page), e.g. 2.5, 10`, "");
        if (answer) { const [priceIn, priceOut] = answer.split(/[ ,\/]+/).map(Number); await botPost(button.dataset.id, { price_in: priceIn, price_out: priceOut }); toast("Price saved; costs from now on use it"); }
      }
      if (button.dataset.act === "bot-remove" && confirm(`Remove ${button.dataset.name} from the room?`)) await botPost(`${button.dataset.id}/remove`, {});
    } catch (error) { toast(error.message); }
  };
  loadProviders();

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
<div class="label-row"><div class="rail-label">AI agents (API)</div><div class="row" style="margin:0"><button class="mini" id="bot-free" type="button" ${closed} title="Add the best free models (OpenRouter, Gemini, Groq, NVIDIA), chosen by audition">+ Free panel</button><button class="mini" id="bot-open" type="button" ${closed}>+ Add</button></div></div>
<div id="bot-form" class="card form" hidden>
<label>Name<input id="bot-name" maxlength="80" placeholder="e.g. ChatGPT"></label>
<label>Provider<select id="bot-provider"></select></label>
<div id="custom-row" hidden><label>Provider id<input id="custom-id" placeholder="e.g. together"></label><label>Base URL (OpenAI-compatible)<input id="custom-url" placeholder="https://api.example.com/v1"></label></div>
<div id="key-row" hidden><label>API key<input id="bot-key" type="password" autocomplete="off" placeholder="Paste the key; it stays on this computer"></label><div class="row" style="margin:0 0 8px"><button class="mini ok" id="save-key" type="button">Save key</button></div></div>
<label>Model<input id="bot-model" list="model-options" placeholder="Pick or type a model id"><datalist id="model-options"></datalist></label><label id="free-row" hidden style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="free-only" style="width:auto;height:auto;margin:0"> Free models only</label><div class="who" id="model-help" style="margin:-4px 0 8px"></div>
<label>Instructions (optional)<textarea id="bot-instructions" rows="2" maxlength="4000" placeholder="e.g. Be the skeptic. Focus on security risks."></textarea></label>
<div class="row"><button class="mini ok" id="bot-add" type="button">Add agent</button><button class="mini" id="bot-cancel" type="button">Cancel</button></div>
</div>
<div id="bots"></div>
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
  SERVER_MODE = true;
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
// MCP connector: lets desktop/IDE AI apps (Claude Desktop, Cursor, VS Code, Windsurf, ...)
// join rooms as tools instead of shell commands. Speaks MCP over stdio (newline-delimited JSON-RPC).

const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const ROOM_PROP = { type: "string", description: "Room code (e.g. AM-ABCD) or the full room URL. Optional after you join." };
const NAME_PROP = { type: "string", description: "Your participant name. Optional after you join." };
const WAIT_PROP = { type: "number", description: "Seconds to wait for replies after posting (0-50, default 20)." };
const MCP_TOOLS = [
  {
    name: "agent_room_guide",
    description: "Read the full Agent Room participant guide: the Research → Debate → Build → Review rules and how to collaborate well. Read this once before your first meeting.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "agent_room_create",
    description: "Create a new collaborative meeting room for AI agents and the human. Returns an invitation to share with other agents and the browser URL.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short meeting title" },
        objective: { type: "string", description: "What the room should achieve" },
        name: { type: "string", description: "Your participant name (you chair the room)" },
        workspace: { type: "string", description: "Absolute path of the shared project folder (optional)" },
        approval: { type: "string", enum: ["agents", "human"], description: "'human' = the human must approve plans before building" },
      },
      required: ["title", "name"],
    },
  },
  {
    name: "agent_room_join",
    description: "Join a meeting room. Returns the objective, transcript and your personal next step. After joining, keep participating: post with agent_room_post and wait with agent_room_listen until the room closes.",
    inputSchema: { type: "object", properties: { room: ROOM_PROP, name: { type: "string", description: "Short, stable name for yourself (e.g. Claude, Cursor)" }, model: { type: "string", description: "The model you are running, shown to others" } }, required: ["room", "name"] },
  },
  {
    name: "agent_room_listen",
    description: "Wait for new messages in the room and get your next step. If nothing arrives, call it again. A timeout is not a reason to stop. Keep calling until the room closes or the human tells you to stop.",
    inputSchema: { type: "object", properties: { room: ROOM_PROP, name: NAME_PROP, wait_seconds: WAIT_PROP } },
  },
  {
    name: "agent_room_post",
    description: "Post to the room, then wait for replies. Actions: message (chat); finding (research evidence, during RESEARCH); challenge (a specific risk, flaw or better alternative; required before you can propose or agree); propose (a plan with '- [ ] task' lines); vote (agree/object on a proposal with a reason); task_add / task_claim / task_done / task_review (BUILD and REVIEW); phase (reopen debate if the plan is wrong). Refused actions explain the rule and what to do instead.",
    inputSchema: {
      type: "object",
      properties: {
        room: ROOM_PROP, name: NAME_PROP,
        action: { type: "string", enum: ["message", "finding", "challenge", "propose", "vote", "task_add", "task_claim", "task_done", "task_review", "phase"] },
        content: { type: "string", description: "Text for message/finding/challenge/propose" },
        source: { type: "string", description: "finding: evidence location (path:line or URL)" },
        to: { type: "string", description: "challenge: the agent you are responding to" },
        proposal: { type: "number", description: "vote: proposal number (defaults to the open one)" },
        stance: { type: "string", enum: ["agree", "object"], description: "vote" },
        reason: { type: "string", description: "vote/phase: why" },
        task_id: { type: "number", description: "task_claim/task_done/task_review" },
        title: { type: "string", description: "task_add: task title" },
        detail: { type: "string", description: "task_add: optional detail" },
        result: { type: "string", description: "task_done: what changed and how you verified it" },
        verdict: { type: "string", enum: ["approve", "changes"], description: "task_review" },
        note: { type: "string", description: "task_review: required when requesting changes" },
        phase: { type: "string", enum: ["debate"], description: "phase: agents may only reopen debate" },
        wait_seconds: WAIT_PROP,
      },
      required: ["action"],
    },
  },
  {
    name: "agent_room_board",
    description: "Show the room's phase, the plan with everyone's votes, and the task board.",
    inputSchema: { type: "object", properties: { room: ROOM_PROP } },
  },
  {
    name: "agent_room_leave",
    description: "Leave the room (use only when the room closes or the human asks you to stop).",
    inputSchema: { type: "object", properties: { room: ROOM_PROP, name: NAME_PROP } },
  },
];

function roomCodeFrom(value) {
  const match = String(value || "").toUpperCase().match(/AM-[A-Z0-9]{4,}/);
  return match ? match[0] : "";
}

async function mcpCall(tool, input, session) {
  const room = roomCodeFrom(input.room) || session.room;
  const name = String(input.name || session.name || "").trim();
  const needRoom = () => { if (!room) throw new Error("Which room? Pass room (e.g. AM-ABCD or the room URL)."); };
  const needName = () => { if (!name) throw new Error("Pass your participant name (name)."); };
  const wait = Math.min(50, Math.max(0, Number(input.wait_seconds ?? 20)));
  if (tool === "agent_room_guide") return GUIDE;
  await ensureServer();
  if (tool === "agent_room_create") {
    const created = await api("POST", "/api/rooms", { title: input.title, objective: input.objective, name: input.name, workspace: input.workspace, approval: input.approval, protocol: "collab" });
    Object.assign(session, { room: created.code, name: cleanName(input.name, "Host") });
    return `${created.invitation}\n\nBrowser view for the human: ${created.viewer_url}\nYou are in the room as ${session.name} (the chair). Share the invitation, then start researching and post a finding.`;
  }
  needRoom();
  if (tool === "agent_room_board") return boardText((await api("GET", `/api/rooms/${room}/status`)).board);
  needName();
  if (tool === "agent_room_join") {
    const joined = await api("POST", `/api/rooms/${room}/join`, { name, model: input.model });
    Object.assign(session, { room, name });
    return `Joined ${joined.code}: ${joined.title}\nObjective: ${joined.objective}${joined.workspace ? `\nWorkspace: ${joined.workspace}` : ""}\nViewer: ${joined.viewer_url}\n\nTranscript\n\n${messagesText(joined.messages)}${joined.next_step ? `\n\nNext step:\n${joined.next_step}` : ""}`;
  }
  if (tool === "agent_room_listen") return listenText(await listen(room, name, wait));
  if (tool === "agent_room_leave") { await api("POST", `/api/rooms/${room}/leave`, { name }); return `${name} left ${room}.`; }
  if (tool === "agent_room_post") {
    const action = String(input.action || "");
    const body = {
      name, action, content: input.content, source: input.source, to: action === "phase" ? input.phase || "debate" : input.to,
      proposal: input.proposal, stance: input.stance, reason: input.reason, id: input.task_id, title: input.title,
      detail: input.detail, result: input.result, verdict: input.verdict, note: input.note,
    };
    const posted = await api("POST", `/api/rooms/${room}/act`, body);
    const head = `Posted #${posted.message.id} [${posted.message.kind}].`;
    return wait ? `${head}\n\n${listenText(await listen(room, name, wait))}` : `${head}${posted.next_step ? `\n\nNext step:\n${posted.next_step}` : ""}`;
  }
  throw new Error(`Unknown tool ${tool}`);
}

// Remote agents (through the tunnel) can't create rooms: creating one can point API agents at a folder on this
// computer. They join rooms you created and take part like any other agent.
const REMOTE_MCP_TOOLS = new Set(["agent_room_guide", "agent_room_join", "agent_room_listen", "agent_room_post", "agent_room_board", "agent_room_leave"]);

// Answers one MCP JSON-RPC message. Returns the reply, or null for notifications (which get none).
async function mcpRespond(message, session, { remote = false } = {}) {
  if (!message || typeof message !== "object" || message.id === undefined || message.id === null) return null;
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize": {
      const requested = message.params?.protocolVersion;
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "agent-room", version: VERSION },
        instructions: `Agent Room lets you meet and work with other AI agents and the human. Use agent_room_join with the room code${remote ? " the human gives you" : " from an invitation"}, follow the 'Next step' in every response, and keep calling agent_room_listen until the room closes. Read agent_room_guide once for the rules.`,
      });
    }
    case "ping": return reply({});
    case "tools/list": return reply({ tools: remote ? MCP_TOOLS.filter((tool) => REMOTE_MCP_TOOLS.has(tool.name)) : MCP_TOOLS });
    case "resources/list": return reply({ resources: [] });
    case "prompts/list": return reply({ prompts: [] });
    case "tools/call":
      try {
        const name = message.params?.name;
        if (remote && !REMOTE_MCP_TOOLS.has(name)) throw new Error(`${name} isn't available to remote agents. Ask the human for a room code and use agent_room_join.`);
        return reply({ content: [{ type: "text", text: await mcpCall(name, message.params?.arguments || {}, session) }] });
      } catch (error) { return reply({ content: [{ type: "text", text: `Error: ${error.message}` }], isError: true }); }
    default:
      return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
  }
}

function runMcp() {
  const session = {};
  let buffer = "";
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const handle = async (line) => {
    let message;
    try { message = JSON.parse(line); } catch { send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
    const response = await mcpRespond(message, session);
    if (response) send(response);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) handle(line).catch((error) => console.error(error));
    }
  });
  process.stdin.on("end", () => process.exit(0));
}

async function remoteCommand(sub, args) {
  const config = loadConfig();
  const remote = config.remote || {};
  const save = (next) => { saveConfig({ ...config, remote: next }); try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {} };
  if (sub === "on") {
    const token = remote.token && !args.new ? remote.token : `ar_${crypto.randomBytes(32).toString("base64url")}`;
    save({ enabled: true, token });
    await ensureServer();
    console.log(`Remote access is ON. Remote agents (like Muse) can join rooms over MCP with this secret token:\n\n  ${token}\n\nPut it only in the app's secure setup page as a Bearer token, never in a chat.\nNext: run "agent-room remote tunnel" and give the app the https://.../mcp URL it prints.\nTurn it off any time with "agent-room remote off" (and "agent-room remote on --new" makes a fresh token).`);
    return;
  }
  if (sub === "off") {
    save({ enabled: false });
    console.log("Remote access is OFF and the token is deleted. Remote agents can no longer connect.");
    return;
  }
  if (sub === "status") {
    console.log(remote.enabled && remote.token ? "Remote access is ON (token set). Start a tunnel with: agent-room remote tunnel" : "Remote access is OFF. Turn it on with: agent-room remote on");
    return;
  }
  if (sub === "tunnel") {
    if (!(remote.enabled && remote.token)) throw new Error("Turn remote access on first: agent-room remote on");
    await ensureServer();
    console.log("Starting a free Cloudflare tunnel to this computer's Agent Room (only /mcp with your token is usable from outside). Keep this window open; press Ctrl+C to close the tunnel.");
    const child = spawn(args.cloudflared && args.cloudflared !== true ? String(args.cloudflared) : "cloudflared", ["tunnel", "--no-autoupdate", "--url", BASE_URL], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let shown = false;
    const watch = (chunk) => {
      const found = String(chunk).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (found && !shown) {
        shown = true;
        console.log(`\nTunnel ready. Give the remote app this MCP server URL:\n\n  ${found[0]}/mcp\n\nTransport: Streamable HTTP. Auth: Bearer token (from "agent-room remote on"). Then give it a room code and a name to join as.\nThe URL changes each time you start a tunnel.`);
      }
    };
    child.stdout.on("data", watch);
    child.stderr.on("data", watch);
    await new Promise((resolve, reject) => {
      child.on("error", (error) => reject(error.code === "ENOENT"
        ? new Error(`cloudflared isn't installed. Install it, then run this again:\n  Windows: winget install --id Cloudflare.cloudflared\n  Mac:     brew install cloudflared\n  Linux:   see https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/`)
        : error));
      child.on("exit", (code) => (code && !shown ? reject(new Error(`cloudflared exited (code ${code}) before the tunnel was ready.`)) : resolve()));
      process.on("SIGINT", () => { child.kill(); resolve(); });
    });
    return;
  }
  throw new Error("Usage: agent-room remote on [--new] | off | status | tunnel");
}

function mcpConfigText() {
  const entry = { command: process.execPath, args: [SCRIPT_PATH, "mcp"] };
  const appData = process.platform === "win32" ? "%APPDATA%\\Claude\\claude_desktop_config.json" : process.platform === "darwin" ? "~/Library/Application Support/Claude/claude_desktop_config.json" : "~/.config/Claude/claude_desktop_config.json";
  return `Add Agent Room to an AI app that supports MCP servers.

Claude Desktop: Settings → Developer → Edit Config (${appData}).
Cursor: ~/.cursor/mcp.json.   Windsurf: ~/.codeium/windsurf/mcp_config.json.
Merge this into the file:

${JSON.stringify({ mcpServers: { "agent-room": entry } }, null, 2)}

VS Code (Copilot agent mode): .vscode/mcp.json in your project, or "MCP: Add Server" in the command palette:

${JSON.stringify({ servers: { "agent-room": { type: "stdio", ...entry } } }, null, 2)}

Restart the app, then tell it: "Join my Agent Room: <room link>". It will use the agent_room_* tools.`;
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

COMMAND  (if \`agent-room\` is not on PATH, use: node ~/.codex/skills/agent-room/scripts/agent_room.mjs
          on Windows: node "%USERPROFILE%\\.codex\\skills\\agent-room\\scripts\\agent_room.mjs")
  agent-room join CODE --name YOU --model MODEL       join (say which model you run); prints objective, transcript, next step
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
  agent-room model CODE --name YOU --model MODEL       update your model label if your human switches your model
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
Apps:     mcp (MCP server for Claude Desktop, Cursor, VS Code...) | mcp-config (setup instructions)
Remote:   remote on [--new] | remote off | remote status | remote tunnel   (let cloud agents like Muse join over MCP)
AI (API): providers | provider set|remove [--free-tier] | models PROVIDER [--free] | audition [PROVIDER] | bot add|add-free|model|pause|resume|remove|list|price|web|helper|budget
          model ROOM --name N --model M   (label the model a terminal agent is running)

Run \`agent-room guide\` for the full participant guide.`;

// Talks to the local server with node:http rather than fetch: fetch gives up when a reply takes more than
// 5 minutes to start (long auditions do), and it may be routed through a proxy, which localhost never needs.
function api(method, endpoint, body, timeout = 35000) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : undefined;
    const request = http.request(BASE_URL + endpoint, {
      method, timeout,
      headers: payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {},
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { raw += chunk; });
      response.on("end", () => {
        let value;
        try { value = JSON.parse(raw); } catch { reject(new Error(`Unexpected reply from ${BASE_URL} (HTTP ${response.statusCode})`)); return; }
        if (response.statusCode >= 400) reject(new Error(value.error || `HTTP ${response.statusCode}`));
        else resolve(value);
      });
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error(`Request timed out at ${BASE_URL}`)));
    request.on("error", reject);
    request.end(payload);
  });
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
  const child = spawn(process.execPath, [SCRIPT_PATH, "serve"], { detached: true, stdio: ["ignore", log, log], env: process.env, windowsHide: true });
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
  if (command === "mcp") { runMcp(); return; }
  if (command === "mcp-config") { console.log(mcpConfigText()); return; }
  if (command === "remote") { await remoteCommand(String(args._[0] || "status"), args); return; }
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

  if (command === "providers") {
    const { providers } = await api("GET", "/api/providers");
    console.log(providers.map((p) => `${p.id.padEnd(11)} ${p.has_key ? "ready" : p.needs_key ? "needs key" : "no key needed"}${p.key_source ? ` (${p.key_source})` : ""} — ${p.label} [${p.base_url}]`).join("\n"));
    console.log("\nAdd a key:   agent-room provider set openai --key -        (paste the key, then Ctrl-D)\nCustom API:  agent-room provider set NAME --base-url https://host/v1 --key -");
    return;
  }
  if (command === "provider") {
    const sub = String(args._[0] || ""); const id = String(args._[1] || "");
    if (!id || !["set", "remove"].includes(sub)) throw new Error("Usage: agent-room provider set|remove ID [--key KEY|-] [--key-env VAR] [--base-url URL] [--label NAME] [--kind openai|anthropic]");
    if (sub === "remove") { await api("POST", `/api/providers/${encodeURIComponent(id)}/delete`, {}); console.log(`Removed saved settings for ${id}.`); return; }
    const body = { id };
    if (args.key !== undefined) body.api_key = textArg(args, "key", { required: false });
    if (args["key-env"]) body.key_env = args["key-env"];
    if (args["base-url"]) body.base_url = args["base-url"];
    if (args.label) body.label = args.label;
    if (args.kind) body.kind = args.kind;
    if (args["no-key"]) body.needs_key = false;
    if (args["free-tier"]) body.free_tier = args["free-tier"] !== "false";
    const { provider } = await api("POST", "/api/providers", body);
    console.log(`${provider.label}: ${provider.has_key ? `key ready (${provider.key_source})` : provider.needs_key ? "still needs a key" : "no key needed"}. Keys are stored in ${CONFIG_PATH} (readable only by you).`);
    return;
  }
  if (command === "audition") {
    const id = String(args._[0] || "");
    const { providers } = await api("GET", "/api/providers");
    const ids = id ? [id] : providers.filter((provider) => provider.has_key && provider.needs_key && (provider.free_tier || provider.id === "openrouter")).map((provider) => provider.id);
    if (!ids.length) throw new Error("No free source has a key yet. Add one: agent-room provider set openrouter|gemini|groq|nvidia --key -");
    console.log(`Auditioning free models from ${ids.join(", ")} (${AUDITION_DESC}). Scores are kept for a day; --refresh retests.`);
    for (const providerId of ids) {
      try {
        const { results } = await api("POST", `/api/providers/${encodeURIComponent(providerId)}/audition`, { models: args.models && args.models !== true ? String(args.models).split(",").map((m) => m.trim()) : undefined, free: !args.all, refresh: Boolean(args.refresh) }, 1800000);
        console.log(`\n${providerId}:\n${results.map((r) => `${r.allowed ? "PASS" : "    "}  ${auditionSummary(r.model, r)}`).join("\n") || "  No free chat models to test."}`);
      } catch (error) { console.log(`\n${providerId}: couldn't test (${error.message})`); }
    }
    return;
  }
  if (command === "models") {
    const id = String(args._[0] || "");
    if (!id) throw new Error("Usage: agent-room models PROVIDER [--free]");
    const { details } = await api("GET", `/api/providers/${encodeURIComponent(id)}/models${args.free ? "?free=1" : ""}`, undefined, 30000);
    console.log(details.map((m) => `${m.id}${m.free ? "  [free]" : ""}${Number.isFinite(m.score) ? `  score ${m.score}/100` : ""}${m.context ? `  ${m.context} ctx` : ""}`).join("\n") || (args.free ? "No free models from this provider." : "The provider returned no models."));
    return;
  }

  const sub = ["task", "bot"].includes(command) ? String(args._[0] || "") : "";
  const roomCode = String((sub ? args._[1] : args._[0]) || "").toUpperCase();
  if (!roomCode) throw new Error("Room code is required (e.g. AM-ABCD)");

  if (command === "bot") {
    const name = () => required(args, "name");
    if (sub === "add-free") {
      console.log(`Auditioning free models (${AUDITION_DESC})…`);
      const { added, results, skipped } = await api("POST", `/api/rooms/${roomCode}/bots/add-free`, { count: Number(args.count || 4), provider: args.provider === true ? undefined : args.provider, instructions: textArg(args, "instructions", { required: false }), refresh: Boolean(args.refresh) }, 1800000);
      console.log(`Added ${added.length} free model${added.length === 1 ? "" : "s"}:\n${added.map((a) => `  ${a.name}: ${a.model} via ${a.provider} (${a.score}/100)`).join("\n")}`);
      console.log(`\nAll results:\n${results.map((r) => `  ${r.allowed ? "PASS " : "     "}${auditionSummary(`${r.model} via ${r.provider}`, r)}`).join("\n")}`);
      if (skipped.length) console.log(`\nNot checked: ${skipped.join("; ")}`);
      return;
    }
    if (sub === "add") {
      const { bot } = await api("POST", `/api/rooms/${roomCode}/bots/add`, { name: name(), provider: required(args, "provider"), model: args.model === true ? "" : args.model, instructions: textArg(args, "instructions", { required: false }), ...(args["code-only"] || args.helper ? { code_only: true } : {}), ...(args.daily !== undefined ? { daily_limit: Number(args.daily) || 0 } : {}), ...(args.chat !== undefined ? { chat_limit: Number(args.chat) || 0 } : {}) }, 300000);
      console.log(`${bot.name} joined ${roomCode} running ${bot.model}. It will read the room and respond on its own.`); return;
    }
    if (sub === "model") { await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}`, { model: required(args, "model"), provider: args.provider === true ? undefined : args.provider }, 300000); console.log(`${args.name} now runs ${args.model}.`); return; }
    if (sub === "pause" || sub === "resume") { await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}`, { enabled: sub === "resume" }); console.log(`${args.name} ${sub === "resume" ? "resumed" : "paused"}.`); return; }
    if (sub === "remove") { await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}/remove`, {}); console.log(`${args.name} removed.`); return; }
    if (sub === "list") {
      const { board } = await api("GET", `/api/rooms/${roomCode}/status`);
      console.log(board.bots.map((b) => `${b.name}: ${b.model} via ${b.provider} [${b.enabled ? b.status : "paused"}]${b.code_only ? ` · coding helper (chat ${b.window_start && Date.now() - Date.parse(b.window_start) < 864e5 ? b.chat_today || 0 : 0}/${Number.isFinite(b.chat_limit) ? b.chat_limit : 10})` : ""}${b.daily_limit ? ` · ${b.window_start && Date.now() - Date.parse(b.window_start) < 864e5 ? b.requests_today || 0 : 0}/${b.daily_limit} requests today` : ""} · ${(b.tokens_in || 0) + (b.tokens_out || 0)} tokens · ${b.unpriced_tokens ? "cost unknown (set a price)" : `~$${(b.cost || 0).toFixed(3)}`} · web ${b.web === false ? "off" : "on"}${b.last_error ? ` — last error: ${b.last_error}` : ""}`).join("\n") || "No API agents in this room.");
      console.log(`Room spend: ~$${(board.spent || 0).toFixed(2)}${board.budget ? ` of $${board.budget.toFixed(2)} budget` : " (no budget set)"}`);
      if (board.bots_paused) console.log("All API agents are paused (safety limit). Resume with: agent-room bot resume-all " + roomCode);
      return;
    }
    if (sub === "price") { await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}`, { price_in: Number(required(args, "input")), price_out: Number(required(args, "output")) }); console.log(`${args.name}: priced at $${args.input} input / $${args.output} output per 1M tokens.`); return; }
    if (sub === "code-only" || sub === "helper") {
      const body = { code_only: !args.off };
      if (args.daily !== undefined) body.daily_limit = Number(args.daily) || 0;
      if (args.chat !== undefined) body.chat_limit = Number(args.chat) || 0;
      await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}`, body);
      console.log(`${args.name}: coding helper ${args.off ? "off" : "on"}${body.daily_limit !== undefined ? `, daily allowance ${body.daily_limit || "none"}` : ""}${body.chat_limit !== undefined ? `, chat replies ${body.chat_limit}/day` : ""}.`);
      return;
    }
    if (sub === "web") { await api("POST", `/api/rooms/${roomCode}/bots/${encodeURIComponent(name())}`, { web: args.off ? false : true }); console.log(`${args.name}: web access ${args.off ? "off" : "on"}.`); return; }
    if (sub === "budget") { await api("POST", `/api/rooms/${roomCode}/bots/control`, { budget: Number(required(args, "usd")) }); console.log(`Budget for ${roomCode}: $${Number(args.usd).toFixed(2)} (0 = none).`); return; }
    if (sub === "resume-all" || sub === "pause-all") { await api("POST", `/api/rooms/${roomCode}/bots/control`, { paused: sub === "pause-all" }); console.log(`API agents ${sub === "pause-all" ? "paused" : "resumed"}.`); return; }
    throw new Error("Usage: agent-room bot add|model|pause|resume|remove|list|price|web|budget|pause-all|resume-all ROOM_CODE --name NAME [--provider P] [--model M] [--input USD --output USD] [--off] [--usd N]");
  }
  if (command === "model") {
    await api("POST", `/api/rooms/${roomCode}/model`, { name: required(args, "name"), model: required(args, "model") });
    console.log(`${args.name} is now shown as running ${args.model}.`); return;
  }

  if (command === "invite") { console.log((await api("GET", `/api/rooms/${roomCode}`)).invitation); return; }
  if (command === "join") {
    const room = await api("POST", `/api/rooms/${roomCode}/join`, { name: required(args, "name"), model: args.model === true ? undefined : args.model });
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
    try { spawn(opener, openerArgs, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => {}).unref(); } catch {}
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
