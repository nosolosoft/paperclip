#!/usr/bin/env python3
"""Detector y CLI del supervisor CEO de Paperclip.

Solo biblioteca estándar. El detector (`run`) NO usa modelo y solo LEE la BD; despierta al CEO
comentando en una de dos tareas permanentes (rutas `unblock` y `merge`). El CEO consulta sus señales con
`pending`, las registra con `ack`, y para devolver una PR al Engineer usa `return`. Las únicas acciones de board
que puede ejecutar son subcomandos acotados: `return`, `merge` (solo tras veredicto LISTA), `cancel-run`.
El CEO responde a Decisiones del propietario con `decision` / `ack-decision`.

Rutas por defecto (sobrescribibles con CEO_SUPERVISOR_CONFIG y CEO_SUPERVISOR_STATE_DIR):
  config: ~/.config/paperclip-ceo-supervisor/config.json
  estado: ~/.local/state/paperclip-ceo-supervisor/{state.json,status.json,acks.jsonl,lock}
"""
import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from datetime import datetime, timezone

# ---------------------------------------------------------------- constantes
POLL_SEC = 120
STALL_MIN = {'todo': 20, 'in_progress': 20, 'in_review': 30}
FREE_MIN = 10
LONG_RUN_MIN = 190
MERGE_SETTLE_MIN = 10
FIRE_MIN_INTERVAL_SEC = {'unblock': 300, 'merge': 600}
CEO_TIMEOUT_MIN = {'unblock': 45, 'merge': 120}
LOOP_MAX = 2
PENDING_LIMIT = {'unblock': 6, 'merge': 2}
STATE_STALE_MIN = 10
NO_RUN_WAIT_SEC = 300
NO_RUN_MAX = 2
# Avisos saltados que no impiden despertar al CEO: la tarea permanente estaba en su reposo `done` y el disparo la reabre.
BENIGN_SKIP_REASONS = ('issue_status_done', 'issue_terminal_status')
RETURN_MAX_24H = 6
DISPATCH_MAX = 3  # disparos sin ack antes de dejar de insistir (pasa a unattended/ceo_timeout)
TOMBSTONE_SEC = 1800  # una clave borrada sigue aceptando `ack` este tiempo
RETURN_VERIFY_SEC = 20
MERGE_MAX_24H = 10
MERGE_OPTIONS = ('merge', 'merge_tasks')  # opciones de ceo.merge_approval que autorizan el merge
MERGE_POLL_TRIES = 24  # x MERGE_POLL_SEC = 120 s esperando al gate de QA/merge
MERGE_POLL_SEC = 5
CANCEL_MAX_24H = 6
CANCEL_QUIET_MIN = 15  # sin heartbeat_run_events en este tiempo
QA_CHECK_MIN = 15  # tras devolver: QA debe estar montada a los 15 min de volver a in_review
QA_WATCH_DAYS = 7
NO_ACTION_OPTIONS = ('self', 'skip', 'done')
OK_CHECKS = ('SUCCESS', 'NEUTRAL', 'SKIPPED')
PR_URL_RE = re.compile(r'^https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)/?$')
MERGE_VERDICT_MAX_AGE = 7200  # el veredicto LISTA debe tener menos de 2 h
MERGE_VIEW_RETRIES = 3
MERGE_VIEW_WAIT = 20
CAPS = ('unblock', 'merge', 'return', 'cancelRun', 'decisionApply')
SECRET_KEY_RE = re.compile(r'(?i)TOKEN|KEY|SECRET')
RETURN_STUCK_HOURS = 24
DECISION_UNAPPLIED_MIN = 30
WAIT_CAUSES = ('run_timeout_waiting', 'lock_wait', 'long_run_hung')  # un noop con estas causas (y recheck) es una espera real
WAIT_NOTE_RE = re.compile(r'(?i)run vivo|live run|ci pend|check pend|checks pend')
WAIT_BACKOFF_MIN = (15, 30, 60, 120)  # espera por clave: 1.ª, 2.ª, 3.ª, 4.ª+ espera seguida sin cambio observable
FAIL_BACKOFF = dict(threshold=2, baseMin=30, capMin=120)  # fallos de run seguidos de una ruta -> pausa exponencial
DIRECT_MERGE_MODES = ('off', 'shadow', 'on')
DIRECT_MERGE_MAX_PASS = 3
APPROVAL_MAX_AGE = 72 * 3600
PATCH_FIELDS = ('status', 'assigneeAgentId', 'comment', 'unblockDescriptor')
ACTION_FIELDS = ('issueId', 'patch', 'expect')
INTERACTION_KIND = 'ask_user_questions'

ROUTES = ('unblock', 'merge')
MODES = ('observe', 'shadow', 'act')
CLOSED = ('done', 'cancelled')
ACTIVE_RUN = "('queued','running','scheduled_retry')"
PENDING_WAKE = "('queued','claimed','deferred_issue_execution')"
OUTCOMES = ('acted', 'commented', 'escalated', 'noop')
VERDICTS = ('LISTA', 'NO_LISTA', 'NO_REVISADA')
CAUSES = (
    'edit_tool_internal_error', 'wrong_worktree', 'decision_already_made', 'run_timeout_waiting', 'lock_wait',
    'inherited_workspace_deleted', 'dead_run_no_disposition', 'handoff_409_422', 'review_round_cap',
    'qa_wake_skipped', 'research_doc_empty', 'long_run_hung', 'owner_decision_needed', 'merge_ready',
    'merge_defect', 'merge_conflict', 'merge_ci_red', 'merge_not_reviewed', 'verdict_unchanged', 'other',
)
UUID_RE = re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
NIL_UUID = '00000000-0000-0000-0000-000000000000'
SHA_RE = re.compile(r'^[0-9a-f]{40}$')
FS = '\x1f'


def config_path():
    return os.environ.get('CEO_SUPERVISOR_CONFIG') or os.path.expanduser('~/.config/paperclip-ceo-supervisor/config.json')


def state_dir():
    return os.environ.get('CEO_SUPERVISOR_STATE_DIR') or os.path.expanduser('~/.local/state/paperclip-ceo-supervisor')


def auth_path():
    return os.environ.get('CEO_SUPERVISOR_AUTH') or os.path.expanduser('~/.paperclip/auth.json')


def sp(name):
    return os.path.join(state_dir(), name)


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def log(msg):
    print(f'# {msg}', file=sys.stderr, flush=True)


# ---------------------------------------------------------------- BD
def q(sql):
    env = dict(os.environ, PGPASSWORD='paperclip')
    out = subprocess.run(['psql', '-h', '127.0.0.1', '-p', '54329', '-U', 'paperclip', '-d', 'paperclip',
                          '-AtF', FS, '-c', sql], capture_output=True, text=True, env=env, timeout=60)
    if out.returncode != 0:
        raise RuntimeError(out.stderr.strip())
    return [line.split(FS) for line in out.stdout.splitlines() if line]


def sql_ids(ids):
    ids = [i for i in ids if i and UUID_RE.match(i)]
    return "'" + "','".join(ids or [NIL_UUID]) + "'"


# ---------------------------------------------------------------- config
def load_config():
    with open(config_path()) as f:
        cfg = json.load(f)
    for k in ('companyId', 'ceoAgentId'):
        if not UUID_RE.match(str(cfg.get(k, ''))):
            raise ValueError(f'config.{k} no es un uuid')
    for pid in (cfg.get('projects') or {}):
        if not UUID_RE.match(pid):
            raise ValueError(f'config.projects: {pid!r} no es un uuid')
    cfg.setdefault('apiBase', 'http://127.0.0.1:3100')
    cfg.setdefault('exclude', [])
    cfg.setdefault('standingIssues', {})
    cfg.setdefault('projects', {})
    return cfg


def capabilities(cfg):
    """Capacidades act por acción. Con modo distinto de act, todas false; con act, true salvo que `capabilities` diga false.
    `merge` es triestado: false | 'approval' (por defecto) | 'auto' (true = 'auto')."""
    if cfg.get('mode') != 'act':
        return {c: False for c in CAPS}
    given = cfg.get('capabilities') or {}
    caps = {c: bool(given.get(c, True)) for c in CAPS if c != 'merge'}
    m = given.get('merge', 'approval')
    caps['merge'] = 'auto' if m is True or m == 'auto' else ('approval' if m == 'approval' else False)
    return caps


def effective_caps(cfg, state):
    """Como `capabilities`, pero también exige que el detector aplique `act` (no degradado a observe)."""
    if state.get('mode') != 'act':
        return {c: False for c in CAPS}
    return capabilities(cfg)


def act_mode_ok(cfg, cap):
    return effective_caps(cfg, load_state())[cap]


def effective_mode(cfg, standing):
    """Devuelve (modo efectivo, motivo de degradación a observe o None)."""
    mode = cfg.get('mode')
    if mode not in MODES:
        return 'observe', f'modo de config inválido: {mode!r}'
    if mode == 'observe':
        return 'observe', None
    for r in ROUTES:
        sid = ((cfg.get('standingIssues') or {}).get(r) or {}).get('id')
        if not sid:
            return 'observe', f'standingIssues.{r} vacío'
        s = (standing or {}).get(r)
        if not s or s.get('status') is None:
            return 'observe', f'tarea permanente {r} ({sid}) no existe en la BD'
    return mode, None


# ---------------------------------------------------------------- instantánea
def snapshot(cfg, watch_ids=()):
    co = cfg['companyId']
    ceo = cfg['ceoAgentId']
    projects = list((cfg.get('projects') or {}).keys())
    issues = {}
    for r in q(f"""
        select i.identifier, i.id::text, i.project_id::text, i.status, coalesce(i.assignee_agent_id::text,''),
               coalesce(i.assignee_user_id,''), replace(i.title, E'\\n',' '),
               coalesce(i.execution_state->>'currentStageType',''), coalesce(i.execution_state->>'qaVerdict',''),
               coalesce(i.execution_state->'returnAssignee'->>'agentId',''),
               coalesce((select string_agg(h->>'headSha', ',' order by h->>'headSha')
                         from jsonb_array_elements(case when jsonb_typeof(i.execution_state->'qaEvidence'->'handoffs')='array'
                              then i.execution_state->'qaEvidence'->'handoffs' else '[]'::jsonb end) h
                         where h->>'headSha' is not null),
                        i.execution_state->'qaEvidence'->'handoff'->>'headSha', ''),
               coalesce((select string_agg(h->>'url', ',' order by h->>'headSha')
                         from jsonb_array_elements(case when jsonb_typeof(i.execution_state->'qaEvidence'->'handoffs')='array'
                              then i.execution_state->'qaEvidence'->'handoffs' else '[]'::jsonb end) h
                         where h->>'url' is not null),
                        i.execution_state->'qaEvidence'->'handoff'->>'url', '')
        from issues i
        where i.company_id='{co}' and i.project_id in ({sql_ids(projects)})
          and i.status in ('todo','in_progress','in_review','blocked') and i.hidden_at is null"""):
        ident, iid, pid, status, agent, user, title, stage, verdict, ret, heads, urls = r
        # Truncate here, not with left() in SQL: the embedded DB is SQL_ASCII, where left() counts bytes and can
        # split a UTF-8 character, which makes psql's output undecodable and every pass fail.
        issues[iid] = dict(identifier=ident, id=iid, project=pid, status=status, agent=agent, user=user, title=title[:90],
                           stage=stage, verdict=verdict, returnAgent=ret,
                           heads=[h for h in heads.split(',') if h], urls=[u for u in urls.split(',') if u])
    standing_cfg = {r: (cfg.get('standingIssues') or {}).get(r) or {} for r in ROUTES}
    standing_ids = [v.get('id') for v in standing_cfg.values() if v.get('id')]
    ids = sql_ids(list(issues) + standing_ids)

    busy = {r[0] for r in q(f"""
        select issue_id::text from heartbeat_runs where company_id='{co}' and status in {ACTIVE_RUN} and issue_id in ({ids})
        union select context_snapshot->>'issueId' from heartbeat_runs where company_id='{co}' and status in {ACTIVE_RUN}
        union select payload->>'issueId' from agent_wakeup_requests where company_id='{co}' and status in {PENDING_WAKE}
        union select id::text from issues where company_id='{co}' and id in ({ids})
          and execution_state->'monitor'->>'status' = 'scheduled'
          and (execution_state->'monitor'->>'nextCheckAt')::timestamptz > now() - interval '15 minutes'
          and id not in ({sql_ids(standing_ids) if standing_ids else "null"})""") if r[0]}

    blockers = {}
    for blocked, ident, bstatus in q(f"""
        select j.id::text, i.identifier, i.status from issue_relations r
        join issues i on i.id=r.issue_id join issues j on j.id=r.related_issue_id
        where r.company_id='{co}' and r.type='blocks' and j.id in ({ids})"""):
        blockers.setdefault(blocked, []).append((ident, bstatus))

    interactions = [dict(id=r[0], issueId=r[1], kind=r[2], policy=r[3], addressee=(r[4] == 't')) for r in q(f"""
        select id::text, issue_id::text, kind, coalesce(effective_resolver_policy,''), (addressee_user_id is not null)
        from issue_thread_interactions where company_id='{co}' and status='pending' and issue_id in ({ids})""")]

    long_runs = [dict(id=r[0], issueId=r[1]) for r in q(f"""
        select id::text, coalesce(issue_id::text, context_snapshot->>'issueId', '') from heartbeat_runs
        where company_id='{co}' and status='running' and started_at < now() - interval '{LONG_RUN_MIN} minutes'""")]

    merge_epoch = {r[0]: int(r[1]) for r in q(f"""
        select i.project_id::text, max(extract(epoch from a.created_at))::bigint
        from activity_log a join issues i on i.id::text = a.entity_id
        where a.company_id='{co}' and a.action='issue.qa_merge_gate_completed' and a.created_at > now() - interval '14 days'
        group by 1""") if r[1]}

    standing = {}
    for route, sc in standing_cfg.items():
        sid = sc.get('id')
        if not sid or not UUID_RE.match(sid):
            standing[route] = None
            continue
        rows = q(f"""select status, coalesce(assignee_agent_id::text,''), (hidden_at is not null), (assignee_user_id is null)
                     from issues where company_id='{co}' and id='{sid}'""")
        status, assignee, hidden = (rows[0][0], rows[0][1], rows[0][2] == 't') if rows else (None, '', False)
        no_user = bool(rows) and rows[0][3] == 't'
        # Un aviso `skipped` cuyo run canceló una puerta de Paperclip conserva en `reason` el motivo con que se pidió;
        # el motivo real del salto es el `error_code` de ese run.
        wake = q(f"""select w.status, coalesce(case when w.status='skipped' then r.error_code end, w.reason, ''),
                            extract(epoch from w.created_at)::bigint
                     from agent_wakeup_requests w left join heartbeat_runs r on r.id=w.run_id
                     where w.company_id='{co}' and w.agent_id='{ceo}' and w.payload->>'issueId'='{sid}'
                     order by w.created_at desc limit 1""")
        parked = q(f"""select extract(epoch from min(created_at))::bigint from agent_wakeup_requests
                       where company_id='{co}' and agent_id='{ceo}' and payload->>'issueId'='{sid}' and status in {PENDING_WAKE}
                         and not exists (select 1 from heartbeat_runs where company_id='{co}' and status in {ACTIVE_RUN}
                                         and (issue_id::text='{sid}' or context_snapshot->>'issueId'='{sid}'))""")
        run = q(f"""select max(extract(epoch from created_at))::bigint from heartbeat_runs
                    where company_id='{co}' and agent_id='{ceo}' and (issue_id::text='{sid}' or context_snapshot->>'issueId'='{sid}')""")
        runs = []
        for r in q(f"""select id::text, status, coalesce(error_code,''), extract(epoch from created_at)::bigint,
                              coalesce(extract(epoch from finished_at)::bigint,0), coalesce(usage_json->>'inputTokens','')
                       from heartbeat_runs where company_id='{co}' and agent_id='{ceo}' and status not in {ACTIVE_RUN}
                         and (issue_id::text='{sid}' or context_snapshot->>'issueId'='{sid}')
                       order by created_at desc limit 8"""):
            runs.append(dict(id=r[0], status=r[1], errorCode=r[2] or None, createdAt=int(r[3]), finishedAt=int(r[4]) or None,
                             tokens=int(r[5]) if r[5].isdigit() else None))
        standing[route] = dict(route=route, id=sid, identifier=sc.get('identifier', ''), status=status, live=sid in busy,
                               assignedToCeo=(assignee == ceo), hidden=hidden, unassigned=(assignee == '' and no_user),
                               lastWake=(dict(status=wake[0][0], reason=wake[0][1], at=int(wake[0][2])) if wake else None),
                               lastRunAt=(int(run[0][0]) if run and run[0][0] else None),
                               parkedWakeAt=(int(parked[0][0]) if parked and parked[0][0] else None), runs=runs)

    cfg_revs = int(q(f"""select count(*) from agent_config_revisions where company_id='{co}'
                         and created_by_agent_id is not null and created_at > now() - interval '24 hours'""")[0][0])
    watch = watch_ids if isinstance(watch_ids, dict) else {w: {} for w in watch_ids}
    qa_watch = {}
    for iid, ent in watch.items():
        if not iid or not UUID_RE.match(iid):
            continue
        since_ts = int((ent or {}).get('returnedAt') or 0)
        for r in q(f"""/*qawatch*/ select i.id::text, i.status,
                   coalesce(jsonb_typeof(i.execution_policy->'stages')='array' and exists(
                       select 1 from jsonb_array_elements(i.execution_policy->'stages') s where s->>'type'='review'), false),
                   coalesce(jsonb_typeof(i.execution_state->'currentParticipant')='object', false),
                   coalesce(i.execution_state->>'qaVerdict',''),
                   (exists(select 1 from heartbeat_runs r where r.company_id='{co}'
                             and coalesce(r.issue_id::text, r.context_snapshot->>'issueId')='{iid}'
                             and r.created_at > to_timestamp({since_ts}) and r.error ilike '%final_participant_required%')
                    or exists(select 1 from issue_comments c where c.issue_id='{iid}'
                             and c.created_at > to_timestamp({since_ts}) and c.body ilike '%final_participant_required%')
                    or exists(select 1 from activity_log a where a.company_id='{co}' and a.entity_id='{iid}'
                             and a.created_at > to_timestamp({since_ts}) and a.details::text ilike '%final_participant_required%'))
                   from issues i where i.company_id='{co}' and i.id='{iid}'"""):
            qa_watch[r[0]] = dict(status=r[1], ok=(r[2] == 't' and r[3] == 't'), verdict=r[4], fpr=(r[5] == 't'))
    env_keys = [r[0] for r in q(f"""/*envkeys*/ select k from agents a,
                 jsonb_object_keys(case when jsonb_typeof(a.adapter_config->'env')='object' then a.adapter_config->'env'
                                        else '{{}}'::jsonb end) k
                 where a.company_id='{co}' and a.id='{ceo}'""")]
    decided = [(r[0], r[1], int(r[2]), r[3], r[4]) for r in q(f"""/*decided*/ select d.id::text, coalesce(d.metadata->>'identifier', i.identifier, ''),
                   extract(epoch from d.decided_at)::bigint, d.rule_key, coalesce(d.metadata->>'issueId','')
                 from decisions d left join issues i on i.id = d.origin_issue_id
                 where d.company_id='{co}' and d.origin_agent_id='{ceo}'
                   and (d.rule_key='ceo.owner_action' or (d.rule_key='ceo.merge_approval' and d.chosen_option_id in ('merge','merge_tasks')))
                   and d.status='decided' and d.decided_at is not null and d.decided_at > now() - interval '7 days'""")]
    # último run no-CEO terminado por tarea: parte de la huella observable de una espera (B2)
    last_runs = {r[0]: f'{r[1]}:{r[2]}' for r in q(f"""select distinct on (iid) iid, id::text, status from (
        select coalesce(issue_id::text, context_snapshot->>'issueId') as iid, id, status, created_at from heartbeat_runs
        where company_id='{co}' and agent_id<>'{ceo}' and status not in {ACTIVE_RUN}
          and coalesce(issue_id::text, context_snapshot->>'issueId') in ({ids})) x order by iid, created_at desc""") if r[0]}
    return dict(issues=issues, busy=busy, blockers=blockers, interactions=interactions, longRuns=long_runs,
                mergeEpoch=merge_epoch, standing=standing, configRevs=cfg_revs, qaWatch=qa_watch,
                ceoEnvKeys=env_keys, decided=decided, lastRuns=last_runs)


# ---------------------------------------------------------------- señales (puro)
def _open_blockers(snap, iid):
    return [b for b in snap['blockers'].get(iid, []) if b[1] not in CLOSED]


def _cand(cfg, i, kind, route, key, detail_extra=None, **timing):
    detail = dict(heads=i['heads'], prUrls=i['urls'], returnAssigneeAgentId=i['returnAgent'] or None, mergeEpoch=None,
                  openBlockers=[], interactionId=None, runId=None)
    detail.update(detail_extra or {})
    return dict(key=key, kind=kind, route=route, issueId=i['id'], identifier=i['identifier'],
                project=(cfg.get('projects') or {}).get(i['project'], i['project']), status=i['status'], title=i['title'],
                assigneeAgentId=i['agent'] or None, detail=detail, **timing)


def final_decision_ids(acks):
    return {a.get('decisionId') for a in acks if a.get('type') == 'decision_ack' and a.get('outcome') in ('acted', 'noop')}


def compute_signals(snap, state, now, cfg, acks=()):
    """Calcula las claves vigentes. Muta solo state['track'] (idle/blockedSeen/free). Sin E/S."""
    exclude = set(cfg.get('exclude') or [])
    track = state.setdefault('track', {})
    idle = track.setdefault('idle', {})
    bseen = track.setdefault('blockedSeen', {})
    free = track.setdefault('free', {})
    issues = snap['issues']
    cands = []
    live = set()
    for iid, i in issues.items():
        if i['identifier'] in exclude:
            continue
        live.add(iid)
        status = i['status']
        ob = _open_blockers(snap, iid)
        sig = f"{status}|{i['agent']}|{i['user']}"
        # stall
        if (i['agent'] and status in STALL_MIN and iid not in snap['busy'] and not ob
                and not (status == 'in_review' and i['stage'] == 'approval')):
            t = idle.get(iid)
            if not t or t[1] != sig:
                idle[iid] = t = [now, sig]
            cands.append(_cand(cfg, i, 'stall', 'unblock', f"stall:{iid}:{sig}:{int(t[0])}",
                               dueAt=t[0] + STALL_MIN[status] * 60))
        else:
            idle.pop(iid, None)
        # blocked
        if status == 'blocked':
            bseen.setdefault(iid, now)
            if not ob and iid not in snap['busy']:
                if not snap['blockers'].get(iid):
                    free.pop(iid, None)
                    timing = dict(dueDelay=0)
                else:
                    f = free.setdefault(iid, now)
                    timing = dict(dueAt=f + FREE_MIN * 60)
                cands.append(_cand(cfg, i, 'blocked', 'unblock', f"blocked:{iid}:{int(bseen[iid])}", **timing))
            elif ob:
                free.pop(iid, None)
        else:
            bseen.pop(iid, None)
            free.pop(iid, None)
        # merge
        if status == 'in_review' and i['stage'] == 'approval' and i['verdict'] == 'pass' and i['heads']:
            ep = snap['mergeEpoch'].get(i['project'], 0)
            cands.append(_cand(cfg, i, 'merge', 'merge', f"merge:{iid}:{','.join(i['heads'])}:{ep}",
                               detail_extra=dict(mergeEpoch=ep, openBlockers=[b[0] for b in ob]),
                               dueDelay=MERGE_SETTLE_MIN * 60))
    for x in snap['interactions']:
        i = issues.get(x['issueId'])
        if (i and i['identifier'] not in exclude and x['policy'] == 'anyone' and not x['addressee']
                and x['kind'] == INTERACTION_KIND and x['issueId'] not in snap['busy']):
            cands.append(_cand(cfg, i, 'interaction', 'unblock', f"interaction:{x['id']}",
                               detail_extra=dict(interactionId=x['id']), dueDelay=0))
    for r in snap['longRuns']:
        i = issues.get(r['issueId'])
        if i and i['identifier'] not in exclude:
            cands.append(_cand(cfg, i, 'long_run', 'unblock', f"long_run:{r['id']}",
                               detail_extra=dict(runId=r['id']), dueDelay=0))
    for name in ('idle', 'blockedSeen', 'free'):
        for iid in [k for k in track[name] if k not in live]:
            del track[name][iid]
    done = final_decision_ids(acks)
    for r in snap.get('decided') or []:
        did, ident, _at = r[0], r[1], r[2]
        rule = r[3] if len(r) > 3 else 'ceo.owner_action'
        tid = (r[4] if len(r) > 4 else '') or ''
        if did in done:
            continue
        i = issues.get(tid) or {}
        cands.append(dict(key=f'decision:{did}', kind='decision',
                          route='merge' if rule == 'ceo.merge_approval' else 'unblock',
                          issueId=tid or None, identifier=ident or i.get('identifier') or 'decision',
                          project=(cfg.get('projects') or {}).get(i.get('project'), i.get('project')),
                          status=i.get('status'), title=i.get('title'), assigneeAgentId=i.get('agent') or None,
                          detail=dict(decisionId=did, ruleKey=rule, decidedAt=_at), dueDelay=0))
    for c in cands:
        c['fp'] = issue_fp(snap, c['issueId']) if c.get('issueId') else None
    return cands


# ---------------------------------------------------------------- ciclo de vida (puro)
def _reset_dispatch(e):
    e['firstDispatchedAt'] = None
    e['dispatchCount'] = 0


def apply_lifecycle(state, cands, acks, now, mode, cfg=None):
    old = state.get('signals') or {}
    new = {}
    for c in cands:
        e = old.get(c['key'])
        if e is None:
            due = c['dueAt'] if c.get('dueAt') is not None else now + c.get('dueDelay', 0)
            e = dict(kind=c['kind'], route=c['route'], issueId=c['issueId'], firstSeen=now, dueAt=due,
                     firstDispatchedAt=None, dispatchCount=0, ack=None, looped=False)
            n = sum(1 for a in acks if a.get('type') == 'ack' and a.get('outcome') == 'acted'
                    and a.get('issueId') == c['issueId'] and a.get('kind') == c['kind'] and a.get('at', 0) > now - 86400)
            e['looped'] = n >= LOOP_MAX
        elif 'dispatchCount' not in e:  # estado antiguo
            e['firstDispatchedAt'] = e.pop('dispatchedAt', None)
            e['dispatchCount'] = 1 if e['firstDispatchedAt'] else 0
        for f in ('identifier', 'project', 'status', 'title', 'assigneeAgentId', 'detail'):
            e[f] = c[f]
        e['fp'] = c.get('fp')
        new[c['key']] = e
    # lápidas: claves que acaban de desaparecer siguen aceptando `ack` un rato (el CEO actúa y el detector las borra)
    tomb = {k: v for k, v in (state.get('tombstones') or {}).items() if v['until'] > now and k not in new}
    for k, e in old.items():
        if k not in new:
            tomb[k] = dict(issueId=e['issueId'], kind=e['kind'], until=now + TOMBSTONE_SEC)
    state['tombstones'] = tomb
    wait_on = (cfg or {}).get('waitSuppression', True)
    for e in new.values():
        a = e['ack']
        if not a:
            continue
        if a.get('wait') and wait_on:
            # espera real: solo se vuelve a avisar si cambia lo observable o vence el temporizador por clave
            due = max(a.get('recheckAt') or 0, a.get('at', 0) + wait_backoff_sec(a.get('waitN', 1), cfg))
            changed = a.get('fp') is not None and a['fp'] != e.get('fp')
            if changed or due <= now:
                e['ack'] = None
                _reset_dispatch(e)
        elif a.get('recheckAt') and a['recheckAt'] <= now:
            e['ack'] = None
            _reset_dispatch(e)
    if mode == 'act' and state.get('mode') != 'act':
        for e in new.values():
            a = e['ack']
            if e['route'] == 'unblock' and a and a.get('outcome') == 'noop' and a.get('mode') != 'act':
                e['ack'] = None
                _reset_dispatch(e)
    state['mode'] = mode
    state['signals'] = new
    return new


def pending_signals(state, route, now):
    out = [(k, e) for k, e in (state.get('signals') or {}).items()
           if e['route'] == route and e['dueAt'] <= now and e['ack'] is None and not e['looped']
           and e.get('dispatchCount', 0) < DISPATCH_MAX]
    out.sort(key=lambda ke: (ke[1]['kind'] != 'decision', ke[1]['firstSeen'], ke[0]))
    return out


# ---------------------------------------------------------------- disparo (puro)
FIREABLE = ('done', 'blocked', 'todo', 'in_progress')


def decide_fire(standing, pending_count, last_fire, now):
    """standing: {route,status,live,assignedToCeo,hidden,lastWake{status,reason,at},lastRunAt,parkedWakeAt}; last_fire: {at,noRun} o None.
    Devuelve 'fire', 'wait' o 'stuck:<motivo>'."""
    if pending_count <= 0:
        return 'wait'
    if standing['status'] == 'cancelled':
        return 'stuck:cancelled'
    lw = standing.get('lastWake')
    # Aviso pendiente sin run desde hace rato: aparcado tras una retención de ejecución. Marca la tarea como
    # «viva», pero nada lo va a arrancar hasta que el board resuelva la retención.
    pw = standing.get('parkedWakeAt')
    if pw and now - pw >= NO_RUN_WAIT_SEC:
        why = lw['reason'] if lw and lw['status'] == 'skipped' and lw.get('reason') else None
        return 'stuck:wake_parked_no_run' + (f' ({why})' if why else '')
    if standing['live']:
        return 'wait'
    if not standing.get('assignedToCeo', True) and not standing.get('unassigned'):
        return 'stuck:not_assigned_to_ceo'  # asignada a otro agente o a un usuario; sin asignar se autorrepara al disparar
    if standing.get('hidden'):
        return 'stuck:hidden'
    if standing['status'] not in FIREABLE:
        return f"stuck:status_{standing['status']}"
    fat = int(last_fire['at']) if last_fire else 0   # los epochs de BD van truncados al segundo
    # BENIGN_SKIP_REASONS: avisos saltados porque la tarea permanente estaba cerrada (continuación de una
    # Decisión, reintento en cola); no bloquean al CEO, el disparo del detector la reabre.
    if (last_fire and lw and lw['at'] >= fat and lw['status'] == 'skipped'
            and lw.get('reason') not in BENIGN_SKIP_REASONS
            and int(lw['at'] // 86400) == int(now // 86400)):
        return f"stuck:{lw['reason'] or 'wake_skipped'}"
    if (last_fire and last_fire.get('noRun', 0) >= NO_RUN_MAX
            and not (standing.get('lastRunAt') and standing['lastRunAt'] >= fat)):
        return 'stuck:no_run_after_fire'
    if not last_fire or now - last_fire['at'] >= FIRE_MIN_INTERVAL_SEC[standing['route']]:
        return 'fire'
    return 'wait'


def update_fire_tracking(fire, standing, now):
    """Cuenta disparos sin run posterior (a los 5 min). Muta `fire`."""
    if not fire:
        return
    if standing.get('lastRunAt') and standing['lastRunAt'] >= int(fire['at']):
        fire['noRun'] = 0
        fire['counted'] = True
    elif now - fire['at'] >= NO_RUN_WAIT_SEC and not fire.get('counted'):
        fire['noRun'] = fire.get('noRun', 0) + 1
        fire['counted'] = True


def decision_unapplied_reason(e, now):
    """Señal `decision` ya avisada al CEO y aún sin ack-decision final: pasan DECISION_UNAPPLIED_MIN min desde el primer aviso o se agotan los avisos."""
    fd = e.get('firstDispatchedAt')
    return bool(e['ack'] is None and fd and (now - fd > DECISION_UNAPPLIED_MIN * 60 or e.get('dispatchCount', 0) >= DISPATCH_MAX))


# ---------------------------------------------------------------- esperas por clave (B2) y pausa por fallos (B3), puros
def issue_fp(snap, iid):
    """Huella observable de una tarea: estado, asignación, etapa, veredicto, heads de PR, run vivo, último run y bloqueadores.
    No incluye updatedAt: los comentarios del propio CEO lo mueven y reabrirían la espera en cada aviso."""
    i = snap['issues'].get(iid)
    if not i:
        return None
    bl = ';'.join(sorted(f'{a}:{b}' for a, b in snap['blockers'].get(iid, [])))
    return '|'.join([i['status'], i['agent'], i['user'], i['stage'], i['verdict'], ','.join(i['heads']),
                     'busy' if iid in snap['busy'] else 'idle', (snap.get('lastRuns') or {}).get(iid, ''), bl])


def is_wait_ack(outcome, cause, recheck, note):
    """noop con recheck y causa de espera (run vivo/timeout esperando, lock, run largo con actividad, CI pendiente)."""
    if outcome != 'noop' or not recheck:
        return False
    return cause in WAIT_CAUSES or cause == 'merge_ready' or bool(cause == 'other' and WAIT_NOTE_RE.search(note or ''))


def wait_backoff_sec(n, cfg=None):
    seq = (cfg or {}).get('waitBackoffMin') or WAIT_BACKOFF_MIN
    return seq[max(0, min(int(n or 1), len(seq)) - 1)] * 60


def fail_backoff_sec(n, cfg=None):
    c = dict(FAIL_BACKOFF, **((cfg or {}).get('failureBackoff') or {}))
    if n < c['threshold']:
        return 0
    return min(c['capMin'], c['baseMin'] * 2 ** (n - c['threshold'])) * 60


def run_failed(r):
    return (r['status'] in ('failed', 'timed_out') or r.get('errorCode') == 'acpx_turn_failed'
            or (r['status'] == 'succeeded' and r.get('tokens') == 0))


def update_route_backoff(state, route, standing, now, cfg=None):
    """Cuenta fallos seguidos de los runs del CEO en la tarea permanente de la ruta. Cancelados: neutros.
    Un run correcto reinicia. `nextAt` = fin del último fallo + pausa exponencial."""
    b = state.setdefault('backoff', {}).setdefault(route, dict(failures=0, seenAt=0, nextAt=0, lastError=None))
    for r in sorted(standing.get('runs') or [], key=lambda r: r['createdAt']):
        if r['createdAt'] <= b['seenAt']:
            continue
        b['seenAt'] = r['createdAt']
        if run_failed(r):
            b['failures'] += 1
            b['lastError'] = r.get('errorCode') or r['status']
            b['nextAt'] = (r.get('finishedAt') or r['createdAt']) + fail_backoff_sec(b['failures'], cfg)
        elif r['status'] == 'succeeded':
            b.update(failures=0, nextAt=0, lastError=None)
    return b


def backoff_active(b, now):
    return b['nextAt'] > now



# ---------------------------------------------------------------- vigilancia post-devolución (puro)
def update_qa_watch(state, wsnap, now):
    """state['qaWatch'][issueId] = {identifier, head, returnedAt, inReviewAt, missing, stuck}. wsnap[issueId] = {status, ok, verdict, fpr}.
    Una tarea devuelta vuelve a in_review con el re-handoff del Engineer: a los QA_CHECK_MIN de entrar debe tener
    política con etapa review y `currentParticipant` (`ok`). Si no, `missing`. `stuck`: en las 24 h tras la devolución la tarea
    está `blocked` o algo menciona `final_participant_required` (`fpr`). Se limpia al cumplirse `ok`, al aparecer un
    veredicto distinto de `pass`, al cerrarse la tarea o a los 7 días."""
    watch = state.setdefault('qaWatch', {})
    for iid in list(watch):
        e = watch[iid]
        if now - e['returnedAt'] > QA_WATCH_DAYS * 86400:
            del watch[iid]
            continue
        w = wsnap.get(iid)
        if w is None:
            continue
        if w['status'] in CLOSED:
            del watch[iid]
            continue
        e['stuck'] = (now - e['returnedAt'] <= RETURN_STUCK_HOURS * 3600) and (w['status'] == 'blocked' or bool(w.get('fpr')))
        if w['status'] != 'in_review':
            e['inReviewAt'] = None
            e['missing'] = False
            continue
        if not e.get('inReviewAt'):
            e['inReviewAt'] = now
        if w['ok'] or (w['verdict'] and w['verdict'] != 'pass'):
            del watch[iid]
        elif now - e['inReviewAt'] >= QA_CHECK_MIN * 60:
            e['missing'] = True


# ---------------------------------------------------------------- unattended / status
def build_unattended(state, mode, now, config_revs, cfg, config_problem):
    """Deriva `unattended`. Mantiene state['since'] (cuándo empezó cada problema) para que `sinceAt` sea real."""
    out = []
    si = cfg.get('standingIssues') or {}
    since = state.setdefault('since', {})
    active = {}

    def mark(name):
        active[name] = since.setdefault(name, now)
        return iso(active[name])

    if config_revs > 0:
        out.append(dict(identifier='config', kind='config', reason='config_changed_by_agent', sinceAt=mark('config_changed'),
                        note=f'{config_revs} revisiones de configuración creadas por un agente en 24 h'))
    for k in state.get('secretKeys') or []:
        out.append(dict(identifier='config', kind='config', reason='secret_in_adapter_config', sinceAt=mark(f'secret:{k}'),
                        note=f'adapterConfig.env del CEO contiene la clave {k}'))
    for key, e in (state.get('signals') or {}).items():
        if e['kind'] == 'decision' and decision_unapplied_reason(e, now):
            out.append(dict(identifier=e['identifier'] or 'decision', kind='decision', reason='decision_unapplied',
                            sinceAt=iso(e['firstDispatchedAt']),
                            note=f"Decisión {e['detail'].get('decisionId')} avisada al CEO hace más de {DECISION_UNAPPLIED_MIN} min sin ack-decision"))
    if config_problem:
        ident = (si.get('unblock') or {}).get('identifier') or 'config'
        out.append(dict(identifier=ident, kind='config', reason='ceo_stuck', sinceAt=mark(f'cfg:{config_problem}'),
                        note=config_problem))
    if mode != 'observe':
        for key, e in (state.get('signals') or {}).items():
            fd = e.get('firstDispatchedAt')
            if e['looped']:
                out.append(dict(identifier=e['identifier'], kind=e['kind'], reason='loop', sinceAt=iso(e['firstSeen']),
                                note='mismo problema reaparece tras acciones del CEO'))
            elif (e['kind'] != 'decision' and e['ack'] is None and fd and (e.get('dispatchCount', 0) >= DISPATCH_MAX
                                                or now - fd > CEO_TIMEOUT_MIN[e['route']] * 60)):
                out.append(dict(identifier=e['identifier'], kind=e['kind'], reason='ceo_timeout', sinceAt=iso(fd),
                                note=f"el CEO no atendió la señal tras {e.get('dispatchCount', 0)} avisos"))
        for route, motivo in (state.get('stuck') or {}).items():
            out.append(dict(identifier=(si.get(route) or {}).get('identifier') or route, kind=route, reason='ceo_stuck',
                            sinceAt=mark(f'stuck:{route}:{motivo}'), note=motivo))
        for route, n in (state.get('fireFailures') or {}).items():
            if n >= 3:
                out.append(dict(identifier=(si.get(route) or {}).get('identifier') or route, kind=route,
                                reason='fire_failed', sinceAt=mark(f'fire_failed:{route}'),
                                note=f'{n} fallos HTTP seguidos al despertar al CEO'))
        if state.get('tokenExpiredMtime') is not None:
            out.append(dict(identifier='token', kind='token', reason='board_token_expired', sinceAt=mark('token'),
                            note='token de board caducado: `paperclipai auth login`'))
        for iid, e in (state.get('qaWatch') or {}).items():
            if e.get('stuck'):
                out.append(dict(identifier=e['identifier'], kind='qa', reason='return_stuck', sinceAt=iso(e['returnedAt']),
                                note='tarea devuelta por el CEO: bloqueada o con final_participant_required; no repetir el PATCH, revisar a mano'))
            if e.get('missing'):
                out.append(dict(identifier=e['identifier'], kind='qa', reason='qa_missing_after_return',
                                sinceAt=iso(e['inReviewAt']),
                                note=f"tarea devuelta por el CEO: a los {QA_CHECK_MIN} min de volver a in_review no hay etapa de QA ni participante"))
    for k in [k for k in since if k not in active]:
        del since[k]
    return out


# ---------------------------------------------------------------- estado en disco
def empty_state():
    return dict(signals={}, track=dict(idle={}, blockedSeen={}, free={}), fire={}, stuck={}, fireFailures={},
                tokenExpiredMtime=None, mode=None, lastTickAt=None, tombstones={}, since={}, qaWatch={}, backoff={},
                directMerge=dict(recent=[]))


def load_state():
    st = empty_state()
    try:
        with open(sp('state.json')) as f:
            st.update(json.load(f))
    except FileNotFoundError:
        pass
    return st


def atomic_write(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def save_state(state):
    atomic_write(sp('state.json'), state)


def read_acks():
    out = []
    try:
        with open(sp('acks.jsonl')) as f:
            for line in f:
                line = line.strip()
                if line:
                    try:
                        out.append(json.loads(line))
                    except ValueError:
                        pass
    except FileNotFoundError:
        pass
    return out


def append_ack(line):
    with open(sp('acks.jsonl'), 'a') as f:
        f.write(json.dumps(line, ensure_ascii=False) + '\n')


@contextmanager
def locked():
    os.makedirs(state_dir(), exist_ok=True)
    with open(sp('lock'), 'a') as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


# ---------------------------------------------------------------- HTTP
def board_token(cfg):
    with open(auth_path()) as f:
        return json.load(f)['credentials'][cfg['apiBase']]['token']


def auth_mtime():
    try:
        return os.stat(auth_path()).st_mtime
    except OSError:
        return None


def http_request(method, url, token, body=None, timeout=30):
    """Único punto de E/S HTTP (los tests lo sustituyen). Devuelve (código, json|texto). Código 0: error de red."""
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode('utf-8', 'replace')
            code = resp.status
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        code = e.code
    except (urllib.error.URLError, OSError) as e:
        return 0, {'error': str(e)}
    try:
        return code, json.loads(raw) if raw else None
    except ValueError:
        return code, raw


def api(cfg, method, path, body=None):
    try:
        token = board_token(cfg)
    except (OSError, KeyError, ValueError) as e:
        return 0, {'error': f'sin token de board: {e.__class__.__name__}'}
    return http_request(method, cfg['apiBase'] + path, token, body)


def fire_route(cfg, route, standing, pend, total=None):
    """Despierta al CEO por la ruta. `pend` = señales que el CEO verá. Devuelve (ok, código del primer fallo).
    Tarea permanente sin asignar (un job externo la desasigna al estar `done`): un único PATCH de board
    reasigna al CEO, la reabre y lleva el comentario de disparo; no hay POST de comentario aparte."""
    code, _ = api(cfg, 'POST', f"/api/agents/{cfg['ceoAgentId']}/runtime-state/reset-session",
                  {'taskKey': standing['identifier']})
    if not 200 <= code < 300:
        return False, code
    idents = ', '.join(e['identifier'] for _, e in pend)
    extra = f' (+{total - len(pend)} más)' if total and total > len(pend) else ''
    text = f'Señales pendientes ({route}): {len(pend)} — {idents}{extra}. Ejecuta el playbook.'
    if not standing.get('assignedToCeo', True) and standing.get('unassigned'):
        code, _ = api(cfg, 'PATCH', f"/api/issues/{standing['id']}",
                      {'assigneeAgentId': cfg['ceoAgentId'], 'status': 'todo', 'comment': text})
    else:
        code, _ = api(cfg, 'POST', f"/api/issues/{standing['id']}/comments", {'body': text})
    return (200 <= code < 300), code


# ---------------------------------------------------------------- pasada
def write_status(state, mode, unattended, now, cfg=None):
    pend = {r: len(pending_signals(state, r, now)) for r in ROUTES}
    status = dict(lastTickAt=iso(state['lastTickAt']), mode=mode, pending=pend, unattended=unattended)
    notes = []
    heals = [t for t in state.get('selfHealAt') or [] if now - t < 86400]
    if heals:
        notes.append(dict(kind='self_heal', count=len(heals), lastAt=iso(max(heals)),
                          note='tarea permanente reasignada al CEO tras desasignarla un job externo'))
    for route, b in sorted((state.get('backoff') or {}).items()):
        if b.get('failures') and backoff_active(b, now):
            notes.append(dict(kind='route_backoff', route=route, consecutiveFailures=b['failures'],
                              nextFireAt=iso(b['nextAt']), lastError=b.get('lastError'),
                              note='runs del CEO fallidos seguidos: el detector no vuelve a despertarlo hasta nextFireAt'))
    recent = [r for r in (state.get('directMerge') or {}).get('recent', []) if now - r['at'] < 86400]
    if recent:
        notes.append(dict(kind='direct_merge', mode=direct_merge_mode(cfg or {}), recent=recent[-5:],
                          note='merges aprobados por el propietario gestionados por el detector (shadow: solo registro)'))
    if notes:
        status['notes'] = notes
    atomic_write(sp('status.json'), status)
    return status


def cancel_closed_task_decisions(cfg):
    """Cancela las Decisiones abiertas del CEO cuya tarea (`metadata.issueId`) ya está `done`/`cancelled`:
    quedaron obsoletas y no deben seguir pidiendo acción al propietario. No usa `origin_issue_id`: las
    tareas permanentes NSS-1000/999 están `done` entre runs y son el origen de casi todas."""
    rows = q(f"""select d.id::text, coalesce(i.identifier,'') from decisions d
                 join issues i on i.id::text = d.metadata->>'issueId'
                 where d.company_id='{cfg['companyId']}' and d.status='open' and d.origin_agent_id='{cfg['ceoAgentId']}'
                   and i.status in {CLOSED}""")
    for did, ident in rows:
        code, _ = api(cfg, 'POST', f'/api/decisions/{did}/cancel', {})
        log(f'decisión {did} de {ident} (cerrada) cancelada: {code}')


def run_pass(once=False):
    cfg = load_config()
    snap = snapshot(cfg, load_state().get('qaWatch') or {})
    now = time.time()
    mode, problem = effective_mode(cfg, snap['standing'])
    actions = []
    pend_by_route = {}
    dm_mode = direct_merge_mode(cfg)
    dm_todo = []
    with locked():
        state = load_state()
        acks = read_acks()
        cands = compute_signals(snap, state, now, cfg, acks)
        apply_lifecycle(state, cands, acks, now, mode, cfg)
        update_qa_watch(state, snap.get('qaWatch') or {}, now)
        state['secretKeys'] = sorted(k for k in snap.get('ceoEnvKeys') or [] if SECRET_KEY_RE.search(k))
        # (las decisiones decididas sin ack son señales `decision`: ver compute_signals)
        state['lastTickAt'] = now
        if mode == 'act':
            cancel_closed_task_decisions(cfg)
        stuck = {}
        mt = auth_mtime()
        if state.get('tokenExpiredMtime') is not None and state['tokenExpiredMtime'] != mt:
            state['tokenExpiredMtime'] = None
        for route in ROUTES:
            pend = pending_signals(state, route, now)
            standing = snap['standing'].get(route)
            if mode == 'observe' or standing is None:
                continue
            pend_by_route[route] = pend
            fire = state['fire'].get(route)
            update_fire_tracking(fire, standing, now)
            bo = update_route_backoff(state, route, standing, now, cfg)
            d = decide_fire(standing, len(pend), fire, now)
            if d.startswith('stuck:'):
                stuck[route] = d[6:]
            elif d == 'fire' and state.get('tokenExpiredMtime') is None and not backoff_active(bo, now):
                actions.append((route, standing, pend[:PENDING_LIMIT[route]], len(pend)))
        if dm_mode != 'off' and mode != 'observe':
            dm_todo = [(k, e) for k, e in pending_signals(state, 'merge', now) if direct_merge_candidate(e, dm_mode)][:DIRECT_MERGE_MAX_PASS]
        state['stuck'] = stuck
        unattended = build_unattended(state, mode, now, snap['configRevs'], cfg, problem)
        save_state(state)
        status = write_status(state, mode, unattended, now, cfg)
    if once:
        return status
    if dm_todo:
        handled = run_direct_merges(cfg, dm_mode, dm_todo, now)
        if handled:
            kept = []
            for route, standing, pend, total in actions:
                if route == 'merge':
                    rest = [(k, e) for k, e in pend_by_route['merge'] if k not in handled]
                    if not rest:
                        continue
                    pend, total = rest[:PENDING_LIMIT[route]], len(rest)
                kept.append((route, standing, pend, total))
            actions = kept
    results = [(route, [k for k, _ in pend], fire_route(cfg, route, standing, pend, total))
               for route, standing, pend, total in actions]
    healed = {route: (not standing.get('assignedToCeo', True) and bool(standing.get('unassigned')))
              for route, standing, _p, _t in actions}
    if results:
        with locked():
            state = load_state()
            for route, keys, (ok, code) in results:
                if ok:
                    state['fireFailures'][route] = 0
                    state['fire'][route] = dict(at=now, noRun=(state['fire'].get(route) or {}).get('noRun', 0), counted=False)
                    if healed.get(route):
                        state['selfHealCount'] = state.get('selfHealCount', 0) + 1
                        state['selfHealAt'] = [t for t in state.get('selfHealAt') or [] if now - t < 86400] + [now]
                    for k in keys:
                        sig = state['signals'].get(k)
                        if sig:
                            if not sig.get('firstDispatchedAt'):
                                sig['firstDispatchedAt'] = now
                            sig['dispatchCount'] = sig.get('dispatchCount', 0) + 1
                elif code == 401:
                    state['tokenExpiredMtime'] = auth_mtime() or 0
                else:
                    state['fireFailures'][route] = state['fireFailures'].get(route, 0) + 1
                    log(f'fallo al despertar al CEO ({route}): HTTP {code}')
            unattended = build_unattended(state, mode, now, snap['configRevs'], cfg, problem)
            save_state(state)
            status = write_status(state, mode, unattended, now, cfg)
    return status


def cmd_run(args):
    if args.once:
        print(json.dumps(run_pass(once=True), ensure_ascii=False, indent=1))
        return 0
    while True:
        try:
            run_pass()
        except Exception as exc:  # BD caída, config ilegible...: reintentar en la siguiente pasada
            log(f'pasada fallida: {exc}')
        time.sleep(POLL_SEC)


# ---------------------------------------------------------------- CLI
def out(obj):
    print(json.dumps(obj, ensure_ascii=False))


def last_verdict(acks, issue_id):
    for a in reversed(acks):
        if a.get('type') == 'ack' and a.get('issueId') == issue_id and a.get('verdict'):
            return dict(verdict=a['verdict'], head=a.get('head'), decisionId=a.get('decisionId'))
    return None


def pr_list(heads, urls):
    """Una entrada por PR de una señal de merge: heads y urls salen ordenados por head; si no cuadran, solo los heads."""
    aligned = len(heads) == len(urls)
    res = []
    for n, h in enumerate(heads):
        u = urls[n] if aligned else None
        m = PR_URL_RE.match(u or '')
        res.append(dict(head=h, url=u, repo=m.group(1) if m else None, pr=int(m.group(2)) if m else None))
    return res


def head_verdicts(acks, issue_id, heads):
    """Último veredicto registrado de cada head vigente de la tarea (una señal con varias PRs tiene uno por PR)."""
    res = {}
    for a in acks:
        if a.get('type') == 'ack' and a.get('issueId') == issue_id and a.get('verdict') and a.get('head') in heads:
            res[a['head']] = dict(verdict=a['verdict'], decisionId=a.get('decisionId'))
    return res


def stale_decisions(rows, state):
    """rows: [(id, identifier, issueId, heads, issueStatus[, ruleKey])] de decisiones abiertas ceo.merge_ready / ceo.merge_approval.
    Las tareas ya `done` se dejan: caducan solas (target_completed) y cuentan como acuerdo.
    Una Decisión de merge cubre uno o varios heads (una por PR en las tareas con varias PRs): es obsoleta si alguno
    ya no es un head vigente de la señal, o si su `metadata.after` (7.º campo opcional) cita un head que ya no lo es."""
    cur = {}
    for k, e in (state.get('signals') or {}).items():
        if e['kind'] == 'merge':
            cur.setdefault(e['issueId'], set()).update(e['detail']['heads'])
    res = []
    for row in rows:
        did, ident, iid, heads, istatus = row[:5]
        if istatus == 'done':
            continue
        have = {h for h in (heads or '').split(',') if h}
        try:
            after = json.loads(row[6]) if len(row) > 6 else []
        except ValueError:
            after = False
        after = [] if after is None else after
        # la aprobación de una PR dependiente caduca si su PR previa ya no es un head vigente (no se puede renovar el `after`)
        if (not have or iid not in cur or not have <= cur[iid] or not isinstance(after, list)
                or not all(isinstance(h, str) and h in cur[iid] for h in after)):
            res.append(dict(id=did, identifier=ident))
    return res


def cmd_pending(args):
    cfg = load_config()
    now = time.time()
    st = load_state()
    if not st.get('lastTickAt') or now - st['lastTickAt'] > STATE_STALE_MIN * 60:
        out({'error': 'detector parado'})
        return 3
    route = args.route
    limit = args.limit if args.limit is not None else PENDING_LIMIT[route]
    acks = read_acks()
    final, claimed = decision_ack_sets()
    pend = [(k, e) for k, e in pending_signals(st, route, now)
            if not (e['kind'] == 'decision' and e['detail'].get('decisionId') in final)]
    sigs = []
    caps = effective_caps(cfg, st)
    for k, e in pend[:limit]:
        detail = dict(e['detail'], previousVerdict=last_verdict(acks, e['issueId']))
        if e['kind'] == 'merge':  # una PR por entrada: con varias PRs hay un veredicto y una Decisión por head
            heads = e['detail'].get('heads') or []
            detail['prs'] = pr_list(heads, e['detail'].get('prUrls') or [])
            detail['verdicts'] = head_verdicts(acks, e['issueId'], heads)
        if e['kind'] == 'decision':
            rows = decision_rows(cfg, e['detail'].get('decisionId'))
            detail['decision'] = view_of(cfg, rows[0], final, claimed, caps) if rows else None
        sigs.append(dict(key=k, kind=e['kind'], identifier=e['identifier'], issueId=e['issueId'], project=e['project'],
                         status=e['status'], title=e['title'], assigneeAgentId=e['assigneeAgentId'], detail=detail))
    res = dict(mode=st.get('mode'), capabilities=effective_caps(cfg, st), route=route,
               remaining=max(0, len(pend) - limit), signals=sigs)
    if route == 'merge':
        rows = q(f"""select d.id::text, coalesce(i.identifier,''), coalesce(d.metadata->>'issueId',''),
                            coalesce(d.metadata->>'heads', d.metadata->>'head', ''), coalesce(i.status,''), d.rule_key,
                            coalesce(d.metadata->'after', '[]'::jsonb)::text
                     from decisions d left join issues i on i.id::text = d.metadata->>'issueId'
                     where d.company_id='{cfg['companyId']}' and d.status='open'
                       and d.origin_agent_id='{cfg['ceoAgentId']}' and d.rule_key in ('ceo.merge_ready','ceo.merge_approval')""")
        res['staleDecisions'] = stale_decisions(rows, st)
    out(res)
    return 0


def cmd_ack(args):
    if args.cause not in CAUSES:
        out({'error': 'etiqueta --cause inválida', 'validas': list(CAUSES)})
        return 2
    now = time.time()
    with locked():
        st = load_state()
        e = (st.get('signals') or {}).get(args.key)
        tomb = None if e else (st.get('tombstones') or {}).get(args.key)
        if tomb and tomb['until'] <= now:
            tomb = None
        parts = args.key.split(':')
        line = dict(type='ack', at=now, mode=st.get('mode'), key=args.key,
                    issueId=(e['issueId'] if e else tomb['issueId'] if tomb else (parts[1] if len(parts) > 2 else None)),
                    kind=(e['kind'] if e else tomb['kind'] if tomb else parts[0]), outcome=args.outcome, cause=args.cause)
        for name, val in (('verdict', args.verdict), ('head', args.head), ('decisionId', args.decision_id),
                          ('note', args.note)):
            if val:
                line[name] = val
        recheck = now + args.recheck_min * 60 if args.recheck_min else None
        if recheck:
            line['recheckAt'] = recheck
        fp = e.get('fp') if e else None
        if fp:
            line['fp'] = fp
        if is_wait_ack(args.outcome, args.cause, recheck, args.note):
            n = 1  # esperas seguidas de esta clave sin cambio de huella: 15, 30, 60, 120 min
            for a in reversed([x for x in read_acks() if x.get('type') == 'ack' and x.get('key') == args.key]):
                if a.get('wait') and a.get('fp') == fp:
                    n += 1
                else:
                    break
            line['wait'], line['waitN'] = True, n
        if e is None and tomb is None:
            line['stale'] = True
            append_ack(line)
            out({'ok': False, 'error': 'clave no vigente', 'key': args.key})
            return 2
        append_ack(line)
        if e is not None:
            e['ack'] = dict(at=now, outcome=args.outcome, cause=args.cause, mode=st.get('mode'),
                            **({'recheckAt': recheck} if recheck else {}),
                            **({'wait': True, 'waitN': line['waitN']} if line.get('wait') else {}),
                            **({'fp': fp} if fp else {}))
            save_state(st)
    out({'ok': True, 'key': args.key, **({'note': 'señal ya cerrada por el detector; ack registrado'} if e is None else {})})
    return 0


def cmd_route(args):
    cfg = load_config()
    for r in ROUTES:
        s = (cfg.get('standingIssues') or {}).get(r) or {}
        if args.task in (s.get('id'), s.get('identifier')) and args.task:
            print(r)
            return 0
    print('none')
    return 0


def fail_return(msg, code=4, **extra):
    out({'ok': False, 'error': msg, **extra})
    return code


SECRET_RE = re.compile(r'(?i)bearer\s+[A-Za-z0-9._-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{20,}')


def body_root():
    return os.path.realpath(os.path.expanduser('~/.cache/ceo-triage'))


def read_return_body(path, cfg):
    """Devuelve (cuerpo, None) o (None, motivo). Solo ficheros bajo ~/.cache/ceo-triage/, sin credenciales."""
    real = os.path.realpath(path)
    if not real.startswith(body_root() + os.sep):
        return None, 'el --body-file debe estar bajo ~/.cache/ceo-triage/'
    try:
        with open(real) as f:
            body = f.read()
    except (OSError, UnicodeDecodeError) as e:
        return None, f'no se puede leer --body-file: {e}'
    if not 1 <= len(body) <= 20000:
        return None, 'el cuerpo debe tener entre 1 y 20000 caracteres'
    try:
        tok = board_token(cfg)
    except (OSError, KeyError, ValueError):
        tok = None
    if tok and tok in body:
        return None, 'el cuerpo contiene el token de board'
    if SECRET_RE.search(body):
        return None, 'el cuerpo contiene algo con forma de credencial'
    return body, None


def heads_sql(alias):
    return f"""coalesce((select string_agg(h->>'headSha', ',' order by h->>'headSha')
                         from jsonb_array_elements(case when jsonb_typeof({alias}.execution_state->'qaEvidence'->'handoffs')='array'
                              then {alias}.execution_state->'qaEvidence'->'handoffs' else '[]'::jsonb end) h
                         where h->>'headSha' is not null),
                        {alias}.execution_state->'qaEvidence'->'handoff'->>'headSha', '')"""


def return_state(co, iid):
    rows = q(f"select status, coalesce(assignee_agent_id::text,'') from issues where company_id='{co}' and id='{iid}'")
    return rows[0] if rows else None


def cmd_return(args):
    cfg = load_config()
    co = cfg['companyId']
    if not capabilities(cfg)['return']:
        return fail_return('capacidad return no activa (modo act y capabilities.return)')
    if not SHA_RE.match(args.head or ''):
        return fail_return('--head debe ser un sha de 40 caracteres')
    if not re.match(r'^[A-Z]+-\d+$', args.identifier):
        return fail_return('identificador inválido')
    body, err = read_return_body(args.body_file, cfg)
    if err:
        return fail_return(err)
    rows = q(f"""select i.id::text, i.project_id::text, i.status, coalesce(i.execution_state->>'currentStageType',''),
                        coalesce(i.execution_state->>'qaVerdict',''),
                        coalesce(i.execution_state->'currentParticipant'->>'userId',''),
                        coalesce(i.execution_state->'returnAssignee'->>'agentId',''),
                        {heads_sql('i')}, coalesce(i.execution_policy::text, '')
                 from issues i where i.company_id='{co}' and i.identifier='{args.identifier}'""")
    if not rows:
        return fail_return('tarea no encontrada')
    iid, pid, status, stage, verdict, participant, ret, heads, policy_txt = rows[0]
    try:
        policy = json.loads(policy_txt) if policy_txt else None
    except ValueError:
        policy = None
    if not isinstance(policy, dict) or not any(s.get('type') == 'review' for s in policy.get('stages') or []):
        return fail_return('la tarea no tiene una política con etapa de revisión (QA)')
    if pid not in (cfg.get('projects') or {}):
        return fail_return('la tarea no pertenece a un proyecto supervisado')
    if status != 'in_review' or stage != 'approval' or verdict != 'pass':
        return fail_return(f'la tarea no está en etapa de aprobación con QA PASS (status={status}, etapa={stage}, qaVerdict={verdict})')
    if participant != cfg.get('ownerUserId'):
        return fail_return('el participante actual no es el propietario')
    if args.head not in heads.split(','):
        return fail_return('--head no es uno de los heads de QA de la tarea')
    if not ret or not UUID_RE.match(ret):
        return fail_return('la tarea no tiene returnAssignee')
    ag = q(f"select status from agents where company_id='{co}' and id='{ret}'")
    if not ag or ag[0][0] in ('terminated', 'paused'):
        return fail_return(f"el Engineer de retorno no está disponible ({ag[0][0] if ag else 'inexistente'})")
    now = time.time()
    with locked():
        rets = [a for a in read_acks() if a.get('type') == 'return']
        if any(a.get('issueId') == iid and a.get('head') == args.head for a in rets):
            return fail_return('ya se devolvió esta tarea para este head')
        if sum(1 for a in rets if a.get('at', 0) > now - 86400) >= RETURN_MAX_24H:
            return fail_return(f'más de {RETURN_MAX_24H} devoluciones en 24 h')
    # La transición nativa «solicitar cambios» desde la aprobación (status in_progress) devuelve al Engineer,
    # pero al reenviar a in_review Paperclip vuelve a la etapa que pidió cambios (la aprobación del
    # propietario) y se salta QA sobre el head nuevo (NSS-1022, 26-nov). Se reaplica la misma política con
    # el Engineer asignado: reinicia executionState y el siguiente in_review empieza por la etapa de QA.
    # Nunca executionPolicy:null (borra la política: 422 final_participant_required en NSS-939).
    payload = {'status': 'todo', 'assigneeAgentId': ret, 'assigneeUserId': None, 'executionPolicy': policy,
               'comment': '**Triaje de merge (CEO): NO LISTA**\n\n' + body}
    code, resp = api(cfg, 'PATCH', f'/api/issues/{iid}', payload)
    applied = 200 <= code < 300
    if not applied and code == 0:  # timeout/red: el servidor pudo aplicarlo igualmente
        try:
            cur = return_state(co, iid)
            applied = bool(cur) and cur[0] in ('todo', 'in_progress') and cur[1] == ret
        except Exception:
            applied = False
    if not applied:
        out({'ok': False, 'httpStatus': code,
             'error': 'token de board caducado' if code == 401 else (resp if isinstance(resp, (dict, str)) else None)})
        return 5
    with locked():
        append_ack(dict(type='return', at=now, mode=cfg.get('mode'), issueId=iid, identifier=args.identifier, head=args.head,
                        assigneeAgentId=ret))
        st = load_state()
        st.setdefault('qaWatch', {})[iid] = dict(identifier=args.identifier, head=args.head, returnedAt=now,
                                                 inReviewAt=None, missing=False)
        save_state(st)
    time.sleep(RETURN_VERIFY_SEC)
    try:
        cur = return_state(co, iid)
        busy = q(f"""select 1 from heartbeat_runs where company_id='{co}' and status in {ACTIVE_RUN} and (issue_id='{iid}' or context_snapshot->>'issueId'='{iid}')
                     union select 1 from agent_wakeup_requests where company_id='{co}' and status in {PENDING_WAKE} and payload->>'issueId'='{iid}'""")
    except Exception:
        cur, busy = None, []
    ok = bool(cur) and cur[0] in ('todo', 'in_progress') and cur[1] == ret
    # escrito pero verificación dudosa: código 6 (el CEO NO debe comentar ni escalar)
    out({'ok': True, 'written': True, 'verified': ok, 'status': cur[0] if cur else None, 'runQueued': bool(busy)})
    return 0 if ok else 6


# ---------------------------------------------------------------- merge / cancel-run / decisiones
def run_gh(args, timeout=90):
    """Único punto de E/S con `gh` (los tests lo sustituyen). Devuelve (rc, stdout, stderr)."""
    try:
        p = subprocess.run(['gh', *args], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, '', e.__class__.__name__
    return p.returncode, p.stdout, p.stderr


def gh_summary(text):
    text = SECRET_RE.sub('[redactado]', (text or '').strip().replace('\n', ' '))
    return text[:300]


def checks_problem(rollup):
    """None si hay al menos un check y todos están en SUCCESS/NEUTRAL/SKIPPED y terminados; si no, el motivo."""
    if not rollup:
        return 'la PR no tiene ningún check'
    for c in rollup:
        name = c.get('name') or c.get('context') or '?'
        if c.get('status') and c['status'] != 'COMPLETED':  # CheckRun en curso
            return f'check pendiente: {name}'
        v = c.get('conclusion') or c.get('state') or ''
        if v in ('PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS'):
            return f'check pendiente: {name}'
        if v not in OK_CHECKS:
            return f'check {name}: {v or "sin resultado"}'
    return None


def handoff_pairs(co, iid):
    return [(r[0], r[1]) for r in q(f"""/*pairs*/
        select h->>'headSha', coalesce(h->>'url','')
        from issues i, jsonb_array_elements(case when jsonb_typeof(i.execution_state->'qaEvidence'->'handoffs')='array'
                                              then i.execution_state->'qaEvidence'->'handoffs' else '[]'::jsonb end) h
        where i.company_id='{co}' and i.id='{iid}'
        union all
        select i.execution_state->'qaEvidence'->'handoff'->>'headSha', coalesce(i.execution_state->'qaEvidence'->'handoff'->>'url','')
        from issues i where i.company_id='{co}' and i.id='{iid}' and i.execution_state->'qaEvidence'->'handoff'->>'headSha' is not null""")]


def view_pr(repo, num):
    """Devuelve (pr|None, error). Reintenta ante mergeable/mergeStateStatus UNKNOWN."""
    pr = None
    for attempt in range(MERGE_VIEW_RETRIES):
        rc, so, se = run_gh(['pr', 'view', num, '-R', repo, '--json',
                             'headRefOid,baseRefName,state,mergeable,mergeStateStatus,statusCheckRollup'])
        if rc != 0:
            return None, ('gh pr view falló', gh_summary(se))
        try:
            pr = json.loads(so)
        except ValueError:
            pr = None
        if not isinstance(pr, dict):
            return None, ('gh pr view devolvió JSON ilegible', '')
        if 'UNKNOWN' in (pr.get('mergeable'), pr.get('mergeStateStatus')) and attempt < MERGE_VIEW_RETRIES - 1:
            time.sleep(MERGE_VIEW_WAIT)
            continue
        break
    return pr, None


def integration_refs(pid, repo):
    """Ramas de integración (defaultRef) de los workspaces del proyecto que apuntan a `repo`."""
    return {r[0] for r in q(f"""/*ws*/ select default_ref from project_workspaces where project_id='{pid}'
                                and default_ref is not null and default_ref <> '' and repo_url ilike '%{repo}%'""") if r[0]}


def merge_verdict_problem(verds, cur_heads, head):
    """Veredictos registrados (acks con `verdict`, en orden) frente al merge de `head`. Devuelve (problema|None, ack LISTA de head).
    El veredicto es por PR: el último de `head` debe ser LISTA, y no pueden contradecirlo ni otra PR vigente de la tarea
    ni un veredicto posterior sin head (p. ej. NO_REVISADA). Los de heads ya superados no cuentan."""
    cur = set(cur_heads)
    by_head, anon = {}, None
    for n, a in enumerate(verds):
        if a.get('head') in cur:
            by_head[a['head']] = (n, a)
        elif not a.get('head'):  # los de heads ya superados se ignoran: no pueden tapar un veto sin head
            anon = (n, a)
    mine = by_head.get(head)
    if not mine or mine[1]['verdict'] != 'LISTA':
        return 'el último veredicto registrado para este head no es LISTA: regístralo con `ack --verdict LISTA --head` antes de mergear', None
    other = sorted(h for h, (_, a) in by_head.items() if h != head and a['verdict'] != 'LISTA')
    if other:
        return f'otra PR de la tarea (head {other[0][:8]}) tiene un veredicto distinto de LISTA', None
    if anon and anon[0] > mine[0] and anon[1]['verdict'] != 'LISTA':
        return f"hay un veredicto {anon[1]['verdict']} posterior sin head concreto: repite el triaje", None
    return None, mine[1]


def pending_prerequisites(pid, cur_heads, pairs, after, head):
    """Comprueba en GitHub que las PRs previas (`after`: heads de QA de la misma tarea) están MERGED en su rama de integración.
    Devuelve (pendientes, fallo): fallo = (mensaje, código, extra) si no se puede comprobar; pendientes = [{head, repo, pr, state, base}]."""
    waiting = []
    for h in after:
        if not isinstance(h, str) or not SHA_RE.match(h):
            return None, (f'head previo inválido: {h!r}', 4, {})
        if h == head:
            return None, ('una PR no puede depender de sí misma', 4, {})
        if h not in cur_heads:
            return None, (f'el head previo {h[:8]} no es uno de los heads de QA de la tarea', 4, {})
        url = next((u for hh, u in pairs if hh == h and u), None)
        m = PR_URL_RE.match(url or '')
        if not m:
            return None, (f'la URL del handoff del head previo {h[:8]} no es una PR de GitHub ({url!r})', 4, {})
        repo, num = m.group(1), m.group(2)
        refs = integration_refs(pid, repo)
        if not refs:
            return None, (f'no se puede determinar la rama base (defaultRef) del repo {repo} en los workspaces del proyecto', 4, {})
        rc, so, se = run_gh(['pr', 'view', num, '-R', repo, '--json', 'state,baseRefName'])
        if rc != 0:
            return None, ('gh pr view falló (PR previa)', 5, {'detail': gh_summary(se)})
        try:
            pr = json.loads(so)
        except ValueError:
            pr = None
        if not isinstance(pr, dict):
            return None, ('gh pr view devolvió JSON ilegible (PR previa)', 5, {})
        if pr.get('state') != 'MERGED' or pr.get('baseRefName') not in refs:
            waiting.append(dict(head=h, repo=repo, pr=int(num), state=pr.get('state'), base=pr.get('baseRefName')))
    return waiting, None


def cmd_merge(args):
    cfg = load_config()
    co = cfg['companyId']
    mcap = effective_caps(cfg, load_state())['merge']
    if not mcap:
        return fail_return('capacidad merge no activa (modo efectivo act y capabilities.merge)')
    approved = args.approved_decision
    if approved and not UUID_RE.match(approved):
        return fail_return('--approved-decision inválido')
    if mcap == 'approval' and not approved:
        return fail_return('capabilities.merge=approval: hace falta --approved-decision de una Decisión ceo.merge_approval elegida por el propietario')
    if not SHA_RE.match(args.head or ''):
        return fail_return('--head debe ser un sha de 40 caracteres')
    if not re.match(r'^[A-Z]+-\d+$', args.identifier):
        return fail_return('identificador inválido')
    rows = q(f"""select i.id::text, i.project_id::text, i.status, coalesce(i.execution_state->>'currentStageType',''),
                        coalesce(i.execution_state->>'qaVerdict',''),
                        coalesce(i.execution_state->'currentParticipant'->>'userId',''),
                        coalesce(i.execution_state->'returnAssignee'->>'agentId',''),
                        {heads_sql('i')}
                 from issues i where i.company_id='{co}' and i.identifier='{args.identifier}'""")
    if not rows:
        return fail_return('tarea no encontrada')
    iid, pid, status, stage, verdict, _participant, _ret, heads = rows[0]
    if pid not in (cfg.get('projects') or {}):
        return fail_return('la tarea no pertenece a un proyecto supervisado')
    if status != 'in_review' or stage != 'approval' or verdict != 'pass':
        return fail_return(f'la tarea no está en etapa de aprobación con QA PASS (status={status}, etapa={stage}, qaVerdict={verdict})')
    if args.head not in heads.split(','):
        return fail_return('--head no es uno de los heads de QA de la tarea')
    pairs = handoff_pairs(co, iid)
    head_list = heads.split(',')
    url = next((u for h, u in pairs if h == args.head and u), None)
    m = PR_URL_RE.match(url or '')
    if not m:
        return fail_return(f'la URL del handoff de QA para ese head no es una PR de GitHub ({url!r})')
    repo, num = m.group(1), m.group(2)
    # guardas de BD (antes de tocar GitHub)
    refs = integration_refs(pid, repo)
    if not refs:
        return fail_return(f'no se puede determinar la rama base (defaultRef) del repo {repo} en los workspaces del proyecto')
    if q(f"""/*hold*/ select 1 from decisions where company_id='{co}' and rule_key in ('ceo.merge_ready','ceo.merge_approval')
             and chosen_option_id='hold'
             and metadata->>'issueId'='{iid}' and (',' || coalesce(metadata->>'heads', metadata->>'head', '') || ',') like '%,{args.head},%'"""):
        return fail_return('el propietario eligió no mergear (hold) para este head')
    if q(f"""/*blockers*/ select 1 from issue_relations r join issues b on b.id = r.issue_id
             where r.company_id='{co}' and r.type='blocks' and r.related_issue_id='{iid}' and b.status not in ('done','cancelled')"""):
        return fail_return('la tarea tiene bloqueadores abiertos')
    after = list(args.after or [])
    if approved:
        arow = q(f"""/*approval*/ select d.status, coalesce(d.chosen_option_id,''), coalesce(d.rule_key,''),
                            coalesce(d.metadata->>'issueId',''), coalesce(d.metadata->>'head',''),
                            coalesce(extract(epoch from now() - d.decided_at)::bigint, 999999999),
                            coalesce(d.metadata->'after', '[]'::jsonb)::text
                     from decisions d where d.company_id='{co}' and d.id='{approved}' and d.origin_agent_id='{cfg['ceoAgentId']}'""")
        if not arow:
            return fail_return('Decisión de aprobación no encontrada')
        a_status, a_chosen, a_rule, a_issue, a_head, a_age, *a_extra = arow[0]
        if a_rule != 'ceo.merge_approval' or a_status != 'decided' or a_chosen not in MERGE_OPTIONS:
            return fail_return(f'la Decisión no es una aprobación elegida (regla={a_rule}, status={a_status}, opción={a_chosen})')
        if a_issue != iid or a_head != args.head:
            return fail_return('la Decisión de aprobación es de otra tarea o de otro head')
        if int(a_age) > APPROVAL_MAX_AGE:
            return fail_return('la aprobación del propietario tiene más de 72 h')
        try:
            a_after = json.loads(a_extra[0]) if a_extra else []
        except ValueError:
            a_after = False
        a_after = [] if a_after is None else a_after
        if not isinstance(a_after, list):
            return fail_return('metadata.after de la Decisión de aprobación no es una lista de heads')
        after += [h for h in a_after if h not in after]
    now = time.time()
    with locked():
        acks = read_acks()
        merges = [a for a in acks if a.get('type') == 'merge']
        if any(a.get('issueId') == iid and a.get('head') == args.head for a in merges):
            return fail_return('ya se mergeó esta tarea para este head')
        # El tope frena un CEO desbocado en modo `auto`; un merge con aprobación del propietario (de un solo
        # uso, ligada a tarea y head) ya está autorizado uno a uno y no cuenta contra el tope.
        auto_merges = [a for a in merges if not a.get('approvalId') and a.get('at', 0) > now - 86400]
        if not approved and len(auto_merges) >= MERGE_MAX_24H:
            return fail_return(f'más de {MERGE_MAX_24H} merges sin aprobación en 24 h')
        if approved and any(a.get('approvalId') == approved for a in merges):
            return fail_return('esta aprobación del propietario ya se usó en un merge')
        verds = [a for a in acks if a.get('type') == 'ack' and a.get('issueId') == iid and a.get('verdict')]
        problem, last = merge_verdict_problem(verds, head_list, args.head)
        if problem:
            return fail_return(problem)
        if not approved and now - last.get('at', 0) > MERGE_VERDICT_MAX_AGE:
            return fail_return('el veredicto LISTA tiene más de 2 h: repite el triaje')
    waiting, failure = pending_prerequisites(pid, head_list, pairs, after, args.head)
    if failure:
        return fail_return(failure[0], failure[1], **failure[2])
    if waiting:
        return fail_return('hay PRs previas de la tarea sin mergear en su rama de integración: ' +
                           ', '.join(f"{w['repo']}#{w['pr']}" for w in waiting), waitingFor=waiting)
    pr, err = view_pr(repo, num)
    if err:
        out({'ok': False, 'error': err[0], 'detail': err[1]})
        return 5
    if pr.get('headRefOid') != args.head:
        return fail_return(f"--head no coincide con el head actual de la PR ({pr.get('headRefOid')})")
    if pr.get('state') != 'OPEN':
        return fail_return(f"la PR no está OPEN ({pr.get('state')})")
    if pr.get('baseRefName') not in refs:
        return fail_return(f"la rama base de la PR ({pr.get('baseRefName')}) no es la rama de integración del proyecto ({', '.join(sorted(refs))})")
    if pr.get('mergeable') == 'UNKNOWN' or pr.get('mergeStateStatus') == 'UNKNOWN':
        return fail_return('GitHub aún calcula la mergeabilidad (UNKNOWN)', retry=True)
    if pr.get('mergeable') != 'MERGEABLE':
        return fail_return(f"la PR no es MERGEABLE ({pr.get('mergeable')})")
    if pr.get('mergeStateStatus') in ('DIRTY', 'DRAFT', 'BLOCKED'):
        return fail_return(f"mergeStateStatus {pr.get('mergeStateStatus')}")
    prob = checks_problem(pr.get('statusCheckRollup'))
    if prob:
        return fail_return(prob, retry=prob.startswith('check pendiente'))
    rc, so, se = run_gh(['pr', 'merge', num, '-R', repo, '--merge', '--match-head-commit', args.head])
    if rc != 0:  # incluye timeout: el merge pudo hacerse igualmente
        rc2, so2, _ = run_gh(['pr', 'view', num, '-R', repo, '--json', 'state,mergeCommit'])
        merged = False
        if rc2 == 0:
            try:
                merged = json.loads(so2).get('state') == 'MERGED'
            except ValueError:
                merged = False
        if not merged:
            out({'ok': False, 'error': 'gh pr merge falló', 'detail': gh_summary(se or so)})
            return 5
    with locked():
        append_ack(dict(type='merge', at=now, mode=cfg.get('mode'), issueId=iid, identifier=args.identifier,
                        head=args.head, repo=repo, pr=int(num), approvalId=approved))
    closed = False
    for _ in range(MERGE_POLL_TRIES):
        try:
            closed = bool(q(f"""select 1 from activity_log where company_id='{co}' and action='issue.qa_merge_gate_completed'
                                  and entity_id='{iid}' and created_at >= to_timestamp({int(now) - 5})
                                union select 1 from issues where company_id='{co}' and id='{iid}' and status='done'"""))
        except Exception:
            closed = False
        if closed:
            break
        time.sleep(MERGE_POLL_SEC)
    out({'ok': True, 'merged': True, 'gateClosed': closed, 'repo': repo, 'pr': int(num)})
    return 0 if closed else 6


def live_descendants(pid):
    """Pids descendientes vivos de `pid` (vía ps). Ante error de ps devuelve [-1] (conservador)."""
    try:
        p = subprocess.run(['ps', '-e', '-o', 'pid=,ppid='], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return [-1]
    kids = {}
    for line in p.stdout.splitlines():
        parts = line.split()
        if len(parts) == 2:
            kids.setdefault(int(parts[1]), []).append(int(parts[0]))
    found, todo = [], [pid]
    while todo:
        for c in kids.get(todo.pop(), []):
            found.append(c)
            todo.append(c)
    return found


def cmd_cancel_run(args):
    cfg = load_config()
    co = cfg['companyId']
    if not act_mode_ok(cfg, 'cancelRun'):
        return fail_return('capacidad cancelRun no activa (modo efectivo act y capabilities.cancelRun)')
    rid = args.run_id
    if not UUID_RE.match(rid or ''):
        return fail_return('runId inválido')
    rows = q(f"""select r.status, coalesce(r.agent_id::text,''),
                        coalesce((extract(epoch from now() - r.started_at) / 60)::int, 0),
                        coalesce(i.project_id::text,''),
                        (select count(*) from heartbeat_run_events e where e.run_id = r.id
                            and e.created_at > now() - interval '{CANCEL_QUIET_MIN} minutes'),
                        coalesce(r.process_pid::text,'')
                 from heartbeat_runs r
                 left join issues i on i.id::text = coalesce(r.issue_id::text, r.context_snapshot->>'issueId')
                 where r.company_id='{co}' and r.id='{rid}'""")
    if not rows:
        return fail_return('run no encontrado')
    status, agent, age_min, pid, events, ppid = rows[0]
    if status != 'running':
        return fail_return(f'el run no está running ({status})')
    if int(age_min) < LONG_RUN_MIN:
        return fail_return(f'el run lleva {age_min} min (< {LONG_RUN_MIN})')
    if int(events) > 0:
        return fail_return(f'el run tiene {events} eventos en los últimos {CANCEL_QUIET_MIN} min')
    if pid not in (cfg.get('projects') or {}):
        return fail_return('el run no pertenece a una tarea de un proyecto supervisado')
    if agent == cfg['ceoAgentId']:
        return fail_return('no se cancelan runs del propio CEO')
    if ppid.isdigit() and int(ppid) > 0:
        kids = live_descendants(int(ppid))
        if kids:
            return fail_return(f'proceso vivo: el run (pid {ppid}) tiene {len(kids)} procesos hijo en ejecución')
    now = time.time()
    with locked():
        cancels = [a for a in read_acks() if a.get('type') == 'cancel_run']
        if any(a.get('runId') == rid for a in cancels):
            return fail_return('este run ya se canceló')
        if sum(1 for a in cancels if a.get('at', 0) > now - 86400) >= CANCEL_MAX_24H:
            return fail_return(f'más de {CANCEL_MAX_24H} cancelaciones en 24 h')
    code, resp = api(cfg, 'POST', f'/api/heartbeat-runs/{rid}/cancel', {})
    if not 200 <= code < 300:
        out({'ok': False, 'httpStatus': code,
             'error': 'token de board caducado' if code == 401 else (resp if isinstance(resp, (dict, str)) else None)})
        return 5
    with locked():
        append_ack(dict(type='cancel_run', at=now, mode=cfg.get('mode'), runId=rid, agentId=agent, projectId=pid))
    out({'ok': True, 'cancelled': True, 'runId': rid})
    return 0


def decision_rows(cfg, did=None):
    cond = (f"and d.id='{did}'" if did else
            "and d.status='decided' and d.rule_key in ('ceo.owner_action','ceo.merge_approval') and d.decided_at > now() - interval '7 days'")
    return q(f"""/*decisions*/ select d.id::text, d.status, coalesce(d.chosen_option_id,''), coalesce(d.rule_key,''),
                        d.origin_issue_id::text, d.metadata::text, coalesce(i.identifier,'')
                 from decisions d left join issues i on i.id = d.origin_issue_id
                 where d.company_id='{cfg['companyId']}' and d.origin_agent_id='{cfg['ceoAgentId']}' {cond}
                 order by d.decided_at desc nulls last limit 20""")


def decision_issue_state(cfg, issue_id):
    """{status, assignee, live} de la tarea objetivo o None."""
    if not issue_id or not UUID_RE.match(str(issue_id)):
        return None
    co = cfg['companyId']
    rows = q(f"""/*cur*/ select i.status, coalesce(i.assignee_agent_id::text,''),
                   (exists(select 1 from heartbeat_runs r where r.company_id='{co}' and r.status in {ACTIVE_RUN}
                             and coalesce(r.issue_id::text, r.context_snapshot->>'issueId')='{issue_id}')
                    or exists(select 1 from agent_wakeup_requests w where w.company_id='{co}' and w.status in {PENDING_WAKE}
                             and w.payload->>'issueId'='{issue_id}'))
                 from issues i where i.company_id='{co}' and i.id='{issue_id}'""")
    return dict(status=rows[0][0], assignee=rows[0][1], live=(rows[0][2] == 't')) if rows else None


def action_problem(action, md, cur):
    """Motivo por el que la acción de una Decisión NO es ejecutable ahora, o None."""
    if not isinstance(action, dict):
        return 'sin acción para esa opción'
    if set(action) - set(ACTION_FIELDS):
        return 'la acción tiene campos no permitidos (solo issueId, patch, expect)'
    if not action.get('issueId') or action.get('issueId') != md.get('issueId'):
        return 'action.issueId distinto de metadata.issueId'
    patch = action.get('patch')
    if not isinstance(patch, dict) or not patch:
        return 'la acción no tiene patch'
    if set(patch) - set(PATCH_FIELDS):
        return f"patch con campos fuera de la lista blanca ({', '.join(PATCH_FIELDS)})"
    if 'status' in patch and patch['status'] not in ('todo', 'blocked'):
        return 'patch.status solo puede ser todo o blocked'
    expect = action.get('expect')
    if not isinstance(expect, dict) or 'status' not in expect:
        # decisiones antiguas sin `expect` (legacy_no_expect): ejecutable si la tarea sigue blocked, con agente y sin run vivo
        if cur is None:
            return 'tarea objetivo no encontrada'
        if cur['live']:
            return 'run_vivo: la tarea tiene un run o wake vivo; no actúes ni hagas ack (se reintentará en el siguiente run)'
        if cur['status'] == 'blocked' and cur['assignee']:
            return None
        return f"legacy_no_expect: la tarea no está blocked con agente (ahora status={cur['status']}, assignee={cur['assignee'] or 'ninguno'})"
    if cur is None:
        return 'tarea objetivo no encontrada'
    if cur['live']:
        return 'run_vivo: la tarea tiene un run o wake vivo; no actúes ni hagas ack (se reintentará en el siguiente run)'
    if cur['status'] != expect['status'] or (cur['assignee'] or '') != (expect.get('assigneeAgentId') or ''):
        return f"la tarea cambió desde que se propuso (ahora status={cur['status']}, assignee={cur['assignee'] or 'ninguno'})"
    return None


def decision_view(row, final, claimed, cur, cap_ok):
    did, status, chosen, rule, origin, meta, ident = row
    try:
        md = json.loads(meta or '{}')
    except ValueError:
        md = {}
    actions = md.get('actions') if isinstance(md.get('actions'), dict) else {}
    action = actions.get(chosen)
    if status != 'decided' or rule not in ('ceo.owner_action', 'ceo.merge_approval'):
        reason = f'decisión no aplicable (status={status}, regla={rule})'
    elif rule == 'ceo.merge_approval':
        if chosen not in MERGE_OPTIONS:
            reason = f"opción {chosen or 'ninguna'} sin acción"
        elif did in final:
            reason = 'ya registrada con ack-decision'
        elif did in claimed:
            reason = 'ya reclamada por otro run'
        elif not cap_ok:
            reason = 'capacidad merge desactivada'
        else:
            reason = None
        action = dict(command='merge', identifier=md.get('identifier'), head=md.get('head'), repo=md.get('repo'),
                      pr=md.get('pr'), createTasks=chosen == 'merge_tasks') if chosen in MERGE_OPTIONS else None
    elif not chosen or chosen in NO_ACTION_OPTIONS:
        reason = f"opción {chosen or 'ninguna'} sin acción"
    elif did in final:
        reason = 'ya registrada con ack-decision'
    elif did in claimed:
        reason = 'ya reclamada por otro run'
    elif not cap_ok:
        reason = 'capacidad decisionApply desactivada'
    else:
        reason = action_problem(action, md, cur)
    return dict(id=did, status=status, ruleKey=rule, chosenOptionId=chosen or None, originIssueId=origin,
                originIdentifier=ident, issueId=md.get('issueId'), identifier=md.get('identifier'),
                signalKey=md.get('signalKey'), head=md.get('head'), action=action, acked=did in final,
                claimed=did in claimed, executable=reason is None, reason=reason,
                legacyNoExpect=bool(reason is None and isinstance(action, dict) and rule == 'ceo.owner_action'
                                    and not (isinstance(action.get('expect'), dict) and 'status' in action['expect'])),
                legacyReason='legacy_no_expect' if (reason is None and isinstance(action, dict) and rule == 'ceo.owner_action'
                                                    and not (isinstance(action.get('expect'), dict) and 'status' in action['expect'])) else None)


def decision_ack_state(acks):
    """(final, reclamadas, reclamadas por el detector). Una línea `released` posterior anula la reclamación."""
    final, claimed, mine = set(), set(), set()
    for a in acks:
        if a.get('type') != 'decision_ack':
            continue
        did, oc = a.get('decisionId'), a.get('outcome')
        if oc in ('acted', 'noop'):
            final.add(did)
        elif oc == 'claimed':
            claimed.add(did)
            if a.get('note') == 'detector':
                mine.add(did)
            else:
                mine.discard(did)
        elif oc == 'released':
            claimed.discard(did)
            mine.discard(did)
    return final, claimed, mine


def decision_ack_sets():
    final, claimed, _mine = decision_ack_state(read_acks())
    return final, claimed


def view_of(cfg, row, final, claimed, caps):
    try:
        md = json.loads(row[5] or '{}')
    except ValueError:
        md = {}
    cur = decision_issue_state(cfg, md.get('issueId'))
    cap_ok = bool(caps['merge']) if row[3] == 'ceo.merge_approval' else bool(caps['decisionApply'])
    return decision_view(row, final, claimed, cur, cap_ok)


def cmd_decision(args):
    cfg = load_config()
    if args.decision_id and not UUID_RE.match(args.decision_id):
        out({'error': 'decisionId inválido'})
        return 2
    rows = decision_rows(cfg, args.decision_id)
    final, claimed = decision_ack_sets()
    caps = effective_caps(cfg, load_state())
    if args.decision_id:
        if not rows:
            out({'error': 'decisión no encontrada (o no es del CEO)'})
            return 2
        out(view_of(cfg, rows[0], final, claimed, caps))
        return 0
    views = [view_of(cfg, r, final, claimed, caps) for r in rows if r[0] not in final]
    out({'decisions': views})
    return 0


def cmd_ack_decision(args):
    cfg = load_config()
    if not UUID_RE.match(args.decision_id or ''):
        out({'error': 'decisionId inválido'})
        return 2
    if not decision_rows(cfg, args.decision_id):
        out({'ok': False, 'error': 'decisión no encontrada (o no es del CEO)'})
        return 2
    with locked():
        final, claimed = decision_ack_sets()
        if args.decision_id in final or (args.outcome == 'claimed' and args.decision_id in claimed):
            out({'ok': False, 'error': 'decisión ya registrada o reclamada'})
            return 2
        line = dict(type='decision_ack', at=time.time(), mode=cfg.get('mode'), decisionId=args.decision_id,
                    outcome=args.outcome)
        if args.note:
            line['note'] = args.note
        append_ack(line)
    out({'ok': True, 'decisionId': args.decision_id, 'outcome': args.outcome})
    return 0


def classify_decisions(rows):
    """rows: (rule_key, status, chosen, expiredReason, dismissed, ts[, metaHeads, issueStatus, issueHeads])
    -> [(ts, True|False)] acuerdo/desacuerdo, más reciente primero."""
    res = []
    for row in rows:
        rule, status, chosen, expired, dismissed, ts = row[:6]
        mh, ist, ih = (tuple(row[6:9]) + ('', '', ''))[:3]
        if dismissed == 'true':
            continue
        if rule == 'ceo.merge_ready':
            if chosen == 'ok' or (status == 'expired' and expired == 'target_completed'):
                res.append((ts, True))
            elif chosen == 'hold':
                res.append((ts, False))
        elif rule == 'ceo.merge_not_ready':
            same = bool({h for h in mh.split(',') if h} & {h for h in ih.split(',') if h})
            if ist == 'done' and same:  # el propietario mergeó lo que el CEO dio por no lista
                res.append((ts, False))
            elif chosen == 'ok':
                res.append((ts, True))
            elif chosen == 'disagree':
                res.append((ts, False))
        elif rule == 'ceo.merge_approval':
            if chosen in MERGE_OPTIONS:
                res.append((ts, True))
            elif chosen == 'hold':
                res.append((ts, False))
        elif rule == 'ceo.merged':
            if chosen == 'disagree':
                res.append((ts, False))
            elif chosen == 'ok' or (status == 'expired' and not chosen):
                res.append((ts, True))
    res.sort(key=lambda x: -x[0])
    return res


def cmd_report(args):
    cfg = load_config()
    now = time.time()
    since = now - args.days * 86400
    causes = {}
    for a in read_acks():  # las líneas `stale` también cuentan: son acciones reales reconocidas tarde
        if a.get('type') == 'ack' and a.get('at', 0) >= since:
            causes[a['cause']] = causes.get(a['cause'], 0) + 1
    rows = q(f"""select d.rule_key, d.status, coalesce(d.chosen_option_id,''), coalesce(d.metadata->>'expiredReason',''),
                        coalesce(d.metadata->>'dismissed',''), extract(epoch from coalesce(d.decided_at, d.updated_at))::bigint,
                        coalesce(d.metadata->>'heads',''), coalesce(i.status,''), coalesce({heads_sql('i')}, '')
                 from decisions d left join issues i on i.id::text = d.metadata->>'issueId'
                 where d.company_id='{cfg['companyId']}' and d.origin_agent_id='{cfg['ceoAgentId']}'
                   and d.rule_key in ('ceo.merge_ready','ceo.merge_not_ready','ceo.merged','ceo.merge_approval')""")
    cls = classify_decisions([(r[0], r[1], r[2], r[3], r[4], int(r[5]), r[6], r[7], r[8]) for r in rows])
    window = [c for c in cls if c[0] >= since]
    last20 = cls[:20]
    agree20 = sum(1 for _, ok in last20 if ok)
    out(dict(days=args.days, causes=dict(sorted(causes.items(), key=lambda kv: -kv[1])),
             agreement=dict(agree=sum(1 for _, ok in window if ok), disagree=sum(1 for _, ok in window if not ok)),
             last20=dict(counted=len(last20), agree=agree20)))
    ok = len(last20) == 20 and agree20 == 20
    print('CORTE: OK' if ok else f'CORTE: NO ({agree20}/20)')
    return 0


# ---------------------------------------------------------------- merge directo de aprobaciones (B1)
def direct_merge_mode(cfg):
    v = (cfg or {}).get('directMerge', 'shadow')
    return v if v in DIRECT_MERGE_MODES else 'off'


def direct_merge_candidate(e, dm_mode='on'):
    """Una vez por señal y modo: pasar de shadow a on la reevalúa; un fallback pasa al CEO y no se reintenta."""
    return (e['kind'] == 'decision' and (e.get('detail') or {}).get('ruleKey') == 'ceo.merge_approval'
            and (e.get('directMerge') or {}).get('mode') != dm_mode and not e.get('ack'))


def direct_merge_precheck(repo, num, head):
    """Solo lectura en GitHub. ('merged'|'ready', None) o ('fallback', motivo): lo que exige juicio lo decide el CEO."""
    pr, err = view_pr(repo, str(num))
    if err:
        return 'fallback', ' '.join(x for x in err if x)
    if pr.get('state') == 'MERGED':
        return ('merged', None) if pr.get('headRefOid') == head else ('fallback', 'PR mergeada con otro head')
    if pr.get('headRefOid') != head:
        return 'fallback', f"el head de la PR cambió ({str(pr.get('headRefOid'))[:8]})"
    if pr.get('state') != 'OPEN':
        return 'fallback', f"la PR no está OPEN ({pr.get('state')})"
    if pr.get('mergeable') != 'MERGEABLE':
        return 'fallback', f"la PR no es MERGEABLE ({pr.get('mergeable')})"
    if pr.get('mergeStateStatus') in ('DIRTY', 'DRAFT', 'BLOCKED', 'UNKNOWN'):
        return 'fallback', f"mergeStateStatus {pr.get('mergeStateStatus')}"
    prob = checks_problem(pr.get('statusCheckRollup'))
    if prob:
        return 'fallback', prob
    return 'ready', None


def _run_merge(identifier, head, did):
    """cmd_merge en proceso con la salida capturada. Devuelve (rc, json|{})."""
    import contextlib
    import io
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = cmd_merge(argparse.Namespace(identifier=identifier, head=head, approved_decision=did, after=[]))
    try:
        return rc, json.loads(buf.getvalue().strip().splitlines()[-1])
    except (ValueError, IndexError):
        return rc, {}


def _decision_ack(cfg, did, outcome, note):
    append_ack(dict(type='decision_ack', at=time.time(), mode=cfg.get('mode'), decisionId=did, outcome=outcome, note=note))


def direct_merge_one(cfg, dm_mode, key, e, now):
    """Un merge aprobado. Devuelve rec(outcome en merged|reconciled|would_*|fallback|skipped, reason)."""
    did = e['detail']['decisionId']
    rec = dict(at=now, key=key, decisionId=did, identifier=e.get('identifier'))
    with locked():
        final, claimed, mine = decision_ack_state(read_acks())
    if did in final:
        return dict(rec, outcome='skipped', reason='decisión ya registrada')
    rows = decision_rows(cfg, did)
    if not rows:
        return dict(rec, outcome='fallback', reason='decisión no encontrada')
    caps = effective_caps(cfg, load_state())
    # en shadow solo se calcula lo que se haría: no hace falta la capacidad merge (modo act) para valorarlo
    view = decision_view(rows[0], final, claimed - mine, None, bool(caps['merge']) or dm_mode == 'shadow')
    act = view.get('action') or {}
    if not view['executable']:
        return dict(rec, outcome='fallback', reason=view['reason'])
    if act.get('createTasks'):
        return dict(rec, outcome='fallback', reason='merge_tasks: el CEO crea las tareas y el aviso')
    ident, head, repo, num = act.get('identifier'), act.get('head'), act.get('repo'), act.get('pr')
    if not (ident and head and repo and num and view.get('issueId')):
        return dict(rec, outcome='fallback', reason='metadata de la aprobación incompleta')
    rec['identifier'] = ident
    state, why = direct_merge_precheck(repo, num, head)
    if dm_mode == 'shadow':
        would = {'ready': 'merge', 'merged': 'reconcile'}.get(state, f'fallback_ceo: {why}')
        return dict(rec, outcome='would_' + would.split(':')[0], reason=why or would, would=would)
    if state == 'fallback':
        return dict(rec, outcome='fallback', reason=why)
    if state == 'merged':
        return direct_merge_reconcile(cfg, rec, did, view['issueId'], ident, head, repo, num)
    with locked():
        final, claimed, mine = decision_ack_state(read_acks())
        if did in final or (did in claimed and did not in mine):
            return dict(rec, outcome='skipped', reason='decisión ya registrada o reclamada por otro run')
        _decision_ack(cfg, did, 'claimed', 'detector')
    try:
        rc, res = _run_merge(ident, head, did)
    except Exception as exc:  # puede haberse mergeado igualmente: reconciliar antes de rendirse
        st2, _ = direct_merge_precheck(repo, num, head)
        if st2 == 'merged':
            return direct_merge_reconcile(cfg, rec, did, view['issueId'], ident, head, repo, num)
        with locked():
            _decision_ack(cfg, did, 'released', 'detector: excepción')
        return dict(rec, outcome='fallback', reason=f'excepción en merge: {exc.__class__.__name__}')
    if rc in (0, 6):
        with locked():
            _decision_ack(cfg, did, 'acted', 'detector' + ('' if rc == 0 else ': merge escrito, puerta sin cerrar (exit 6)'))
        return dict(rec, outcome='merged', reason=None, exitCode=rc)
    with locked():
        _decision_ack(cfg, did, 'released', f'detector: merge salió con {rc}')
    return dict(rec, outcome='fallback', reason=str(res.get('error') or f'merge salió con {rc}'), exitCode=rc)


def direct_merge_reconcile(cfg, rec, did, iid, ident, head, repo, num):
    """La PR ya está MERGED en su head aprobado: registra lo que falte sin volver a mergear."""
    with locked():
        acks = read_acks()
        if not any(a.get('type') == 'merge' and a.get('issueId') == iid and a.get('head') == head for a in acks):
            append_ack(dict(type='merge', at=time.time(), mode=cfg.get('mode'), issueId=iid, identifier=ident, head=head,
                            repo=repo, pr=int(num), approvalId=did, reconciled=True))
        final, _c, _m = decision_ack_state(acks)
        if did not in final:
            _decision_ack(cfg, did, 'acted', 'detector: reconciliado, la PR ya estaba mergeada')
    return dict(rec, outcome='reconciled', reason='la PR ya estaba mergeada en el head aprobado')


def run_direct_merges(cfg, dm_mode, todo, now):
    """Procesa aprobaciones de merge. Devuelve las claves resueltas aquí (el CEO no debe ser avisado por ellas)."""
    handled = set()
    for key, e in todo:
        try:
            rec = direct_merge_one(cfg, dm_mode, key, e, now)
        except Exception as exc:  # BD/gh caídos: el CEO se entera como hasta ahora; se reintenta con otra clave/pasada
            log(f'merge directo {key}: {exc}')
            rec = dict(at=now, key=key, decisionId=e['detail'].get('decisionId'), identifier=e.get('identifier'),
                       outcome='fallback', reason=f'excepción: {exc.__class__.__name__}')
        if rec['outcome'] == 'skipped':
            continue
        if rec['outcome'] in ('merged', 'reconciled'):
            handled.add(key)
        with locked():
            if dm_mode == 'shadow':
                append_ack(dict(type='shadow_merge', **{k: v for k, v in rec.items() if k != 'key'}, key=key))
            st = load_state()
            sig = st['signals'].get(key)
            if sig is not None:
                sig['directMerge'] = dict(mode=dm_mode, outcome=rec['outcome'], reason=rec.get('reason'), at=now)
            dm = st.setdefault('directMerge', dict(recent=[]))
            dm['recent'] = (dm.get('recent') or []) + [dict(at=now, decisionId=rec['decisionId'], identifier=rec.get('identifier'),
                                                           outcome=rec['outcome'], reason=rec.get('reason'))]
            dm['recent'] = dm['recent'][-10:]
            save_state(st)
    return handled


def build_parser():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)
    r = sub.add_parser('run')
    r.add_argument('--once', action='store_true', help='una pasada, imprime status.json, sin escrituras a la API')
    r.set_defaults(fn=cmd_run)
    pe = sub.add_parser('pending')
    pe.add_argument('--route', choices=ROUTES, required=True)
    pe.add_argument('--limit', type=int)
    pe.set_defaults(fn=cmd_pending)
    a = sub.add_parser('ack')
    a.add_argument('key')
    a.add_argument('--outcome', choices=OUTCOMES, required=True)
    a.add_argument('--cause', required=True)
    a.add_argument('--verdict', choices=VERDICTS)
    a.add_argument('--head')
    a.add_argument('--decision-id')
    a.add_argument('--recheck-min', type=int)
    a.add_argument('--note')
    a.set_defaults(fn=cmd_ack)
    ro = sub.add_parser('route')
    ro.add_argument('task')
    ro.set_defaults(fn=cmd_route)
    re_ = sub.add_parser('return')
    re_.add_argument('identifier')
    re_.add_argument('--head', required=True)
    re_.add_argument('--body-file', required=True)
    re_.set_defaults(fn=cmd_return)
    me = sub.add_parser('merge')
    me.add_argument('identifier')
    me.add_argument('--head', required=True)
    me.add_argument('--approved-decision')
    me.add_argument('--after', action='append', metavar='HEAD',
                    help='head de QA de otra PR de la tarea que debe estar ya MERGED antes de esta (repetible); '
                         'se suma a metadata.after de la Decisión de aprobación')
    me.set_defaults(fn=cmd_merge)
    cr = sub.add_parser('cancel-run')
    cr.add_argument('run_id')
    cr.set_defaults(fn=cmd_cancel_run)
    de = sub.add_parser('decision')
    de.add_argument('decision_id', nargs='?')
    de.set_defaults(fn=cmd_decision)
    ad = sub.add_parser('ack-decision')
    ad.add_argument('decision_id')
    ad.add_argument('--outcome', choices=('claimed', 'acted', 'noop'), required=True)
    ad.add_argument('--note')
    ad.set_defaults(fn=cmd_ack_decision)
    rp = sub.add_parser('report')
    rp.add_argument('--days', type=int, default=14)
    rp.set_defaults(fn=cmd_report)
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    return args.fn(args)


if __name__ == '__main__':
    sys.exit(main())
