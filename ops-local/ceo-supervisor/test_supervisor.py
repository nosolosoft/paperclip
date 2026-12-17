import unittest

import supervisor as s

CFG = {'projects': {'P1': 'Proj'}, 'exclude': ['NSS-1']}
T0 = 1_000_000.0
MIN = 60


def issue(iid='i1', ident='NSS-10', status='todo', agent='a1', user='', stage='', verdict='', heads=None, project='P1'):
    return dict(identifier=ident, id=iid, project=project, status=status, agent=agent, user=user, title='t', stage=stage,
                verdict=verdict, returnAgent='eng', heads=heads or [], urls=['u'] if heads else [])


def snap(*issues, busy=(), blockers=None, interactions=(), long_runs=(), epoch=None):
    return dict(issues={i['id']: i for i in issues}, busy=set(busy), blockers=blockers or {}, interactions=list(interactions),
                longRuns=list(long_runs), mergeEpoch=epoch or {}, standing={}, configRevs=0)


class Sim:
    """Simula pasadas del detector sin BD."""

    def __init__(self, mode='shadow', acks=None):
        self.state = s.empty_state()
        self.mode = mode
        self.acks = acks or []

    def tick(self, sn, t, mode=None):
        c = s.compute_signals(sn, self.state, t, CFG, self.acks)
        s.apply_lifecycle(self.state, c, self.acks, t, mode or self.mode)
        return self

    def pending(self, route, t):
        return [k for k, _ in s.pending_signals(self.state, route, t)]


class Signals(unittest.TestCase):
    def test_01_stall_after_20_min(self):
        sim = Sim().tick(snap(issue()), T0)
        sim.tick(snap(issue()), T0 + 19 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 19 * MIN), [])
        sim.tick(snap(issue()), T0 + 21 * MIN)
        keys = sim.pending('unblock', T0 + 21 * MIN)
        self.assertEqual(len(keys), 1)
        self.assertTrue(keys[0].startswith('stall:i1:todo|a1|:'))

    def test_02_queued_run_no_signal(self):
        sim = Sim()
        for m in (0, 21, 60):
            sim.tick(snap(issue(), busy=['i1']), T0 + m * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 60 * MIN), [])

    def test_03_open_blocker_no_signal(self):
        bl = {'i1': [('NSS-9', 'in_progress')]}
        sim = Sim()
        for m in (0, 60):
            sim.tick(snap(issue(status='todo'), blockers=bl), T0 + m * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 60 * MIN), [])
        sim.tick(snap(issue(status='blocked'), blockers=bl), T0 + 120 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 180 * MIN), [])

    def test_04_blocked(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(len(sim.pending('unblock', T0)), 1)
        bl = {'i1': [('NSS-9', 'done')]}
        sim2 = Sim().tick(snap(issue(status='blocked'), blockers=bl), T0)
        self.assertEqual(sim2.pending('unblock', T0 + 9 * MIN), [])
        sim2.tick(snap(issue(status='blocked'), blockers=bl), T0 + 11 * MIN)
        self.assertEqual(len(sim2.pending('unblock', T0 + 11 * MIN)), 1)

    def test_05_merge_settle_and_epoch(self):
        i = issue(status='in_review', stage='approval', verdict='pass', heads=['h1'], agent='')
        sim = Sim().tick(snap(i, epoch={'P1': 100}), T0)
        self.assertEqual(sim.pending('merge', T0 + 5 * MIN), [])
        self.assertEqual(len(sim.pending('merge', T0 + 11 * MIN)), 1)
        k1 = sim.pending('merge', T0 + 11 * MIN)[0]
        self.assertEqual(sim.state['signals'][k1]['detail']['mergeEpoch'], 100)
        sim.tick(snap(i, epoch={'P1': 200}), T0 + 12 * MIN)
        keys = sim.pending('merge', T0 + 12 * MIN)
        self.assertEqual(keys, [])
        keys = sim.pending('merge', T0 + 23 * MIN)
        self.assertEqual(len(keys), 1)
        self.assertNotEqual(keys[0], k1)
        self.assertEqual(sim.state['signals'][keys[0]]['route'], 'merge')

    def test_06_excluded(self):
        sim = Sim().tick(snap(issue(ident='NSS-1', status='blocked')), T0)
        self.assertEqual(sim.pending('unblock', T0 + 999 * MIN), [])

    def test_07_interactions(self):
        mk = lambda pol: dict(id='x1', issueId='i1', kind='ask_user_questions', policy=pol, addressee=False)
        sim = Sim().tick(snap(issue(), interactions=[mk('human_only')]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        sim = Sim().tick(snap(issue(), interactions=[mk('anyone')]), T0)
        self.assertEqual(sim.pending('unblock', T0), ['interaction:x1'])

    def test_08_loop(self):
        acks = [dict(type='ack', outcome='acted', issueId='i1', kind='blocked', at=T0 - 3600) for _ in range(2)]
        sim = Sim(acks=acks).tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        un = s.build_unattended(sim.state, 'shadow', T0, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['loop'])
        # acks fuera de 24 h no cuentan
        old = [dict(type='ack', outcome='acted', issueId='i1', kind='blocked', at=T0 - 90000) for _ in range(2)]
        sim = Sim(acks=old).tick(snap(issue(status='blocked', agent='')), T0)
        self.assertEqual(len(sim.pending('unblock', T0)), 1)

    def test_09_recheck(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='noop', cause='other', mode='shadow', recheckAt=T0 + 30 * MIN)
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 10 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 10 * MIN), [])
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 31 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 31 * MIN), [k])

    def test_10_switch_to_act_voids_noop_acks(self):
        sim = Sim(mode='shadow').tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='noop', cause='other', mode='shadow')
        sim.tick(snap(issue(status='blocked', agent='')), T0 + MIN, mode='shadow')
        self.assertEqual(sim.pending('unblock', T0 + MIN), [])
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 2 * MIN, mode='act')
        self.assertEqual(sim.pending('unblock', T0 + 2 * MIN), [k])

    def test_12_lifecycle_keeps_ack_and_dispatch(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k]['firstDispatchedAt'] = T0 + 1
        sim.state['signals'][k]['dispatchCount'] = 2
        sim.state['signals'][k]['ack'] = dict(at=T0, outcome='acted', cause='other', mode='shadow')
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 5 * MIN)
        e = sim.state['signals'][k]
        self.assertEqual(e['firstDispatchedAt'], T0 + 1)
        self.assertEqual(e['dispatchCount'], 2)
        self.assertEqual(e['ack']['outcome'], 'acted')
        self.assertEqual(e['firstSeen'], T0)
        sim.tick(snap(), T0 + 6 * MIN)
        self.assertNotIn(k, sim.state['signals'])


class Fire(unittest.TestCase):
    def standing(self, **kw):
        d = dict(route='unblock', id='s1', identifier='NSS-900', status='done', live=False, lastWake=None, lastRunAt=None)
        d.update(kw)
        return d

    def test_11_decide_fire(self):
        now = 10 * 86400 + 3600.0
        # blocked sin run -> fire
        self.assertEqual(s.decide_fire(self.standing(status='blocked'), 1, None, now), 'fire')
        # run vivo -> wait
        self.assertEqual(s.decide_fire(self.standing(live=True), 1, None, now), 'wait')
        # intervalo mínimo
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(at=now - 100), now), 'wait')
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(at=now - 400), now), 'fire')
        # wake skipped posterior al disparo -> stuck, mientras sea el mismo día UTC
        fire = dict(at=now - 600)
        st = self.standing(lastWake=dict(status='skipped', reason='heartbeat.daily_run_limit', at=now - 590))
        self.assertEqual(s.decide_fire(st, 1, fire, now), 'stuck:heartbeat.daily_run_limit')
        self.assertEqual(s.decide_fire(st, 1, fire, now + 86400), 'fire')
        # dos disparos sin run -> stuck (contados por update_fire_tracking de verdad)
        fire = dict(at=now - 1000, noRun=0, counted=False)
        s.update_fire_tracking(fire, self.standing(), now)
        self.assertEqual(fire['noRun'], 1)
        s.update_fire_tracking(fire, self.standing(), now)  # ya contado: no suma dos veces
        self.assertEqual(fire['noRun'], 1)
        self.assertEqual(s.decide_fire(self.standing(), 1, dict(fire, at=now - 1000), now + 400), 'fire')
        fire2 = dict(at=now - 1000, noRun=1, counted=False)
        s.update_fire_tracking(fire2, self.standing(), now)
        fire = fire2
        self.assertEqual(fire['noRun'], 2)
        self.assertEqual(s.decide_fire(self.standing(), 1, fire, now), 'stuck:no_run_after_fire')
        self.assertEqual(s.decide_fire(self.standing(lastRunAt=now - 500), 1, fire, now), 'fire')
        s.update_fire_tracking(fire, self.standing(lastRunAt=now - 500), now)
        self.assertEqual(fire['noRun'], 0)
        # regresión: lastRunAt llega truncado al segundo desde la BD; un run creado 0,15 s después del disparo
        # (fire.at con fracción) no debe perderse y dejar `stuck:no_run_after_fire` para siempre
        fire3 = dict(at=1795457950.2787178, noRun=2, counted=True)
        st3 = self.standing(lastRunAt=1795457950)
        self.assertEqual(s.decide_fire(st3, 1, fire3, fire3['at'] + 20000), 'fire')
        s.update_fire_tracking(fire3, st3, fire3['at'] + 20000)
        self.assertEqual(fire3['noRun'], 0)
        # sin pendientes
        self.assertEqual(s.decide_fire(self.standing(), 0, None, now), 'wait')
        self.assertEqual(s.decide_fire(self.standing(status='cancelled'), 1, None, now), 'stuck:cancelled')
        # I2: reasignada, oculta, en estado no disparable
        self.assertEqual(s.decide_fire(self.standing(assignedToCeo=False), 1, None, now), 'stuck:not_assigned_to_ceo')
        self.assertEqual(s.decide_fire(self.standing(hidden=True), 1, None, now), 'stuck:hidden')
        self.assertEqual(s.decide_fire(self.standing(status='in_review'), 1, None, now), 'stuck:status_in_review')
        self.assertEqual(s.decide_fire(self.standing(status='backlog'), 1, None, now), 'stuck:status_backlog')

    def test_parked_wake_without_run_is_stuck(self):
        # 2026-12-10, NSS-999: el aviso del detector quedó aparcado tras una retención de ejecución, sin run.
        # Contaba como «vivo», así que la ruta de merges esperó 5 h sin marcarse atascada.
        now = 10 * 86400 + 3600.0
        fire = dict(at=now - 900, noRun=1, counted=True)
        parked = self.standing(route='merge', status='todo', live=True, parkedWakeAt=now - 900,
                               lastWake=dict(status='skipped', reason='execution_reconciliation_required', at=now - 200))
        self.assertEqual(s.decide_fire(parked, 2, fire, now), 'stuck:wake_parked_no_run (execution_reconciliation_required)')
        self.assertEqual(s.decide_fire(dict(parked, lastWake=None), 2, fire, now), 'stuck:wake_parked_no_run')
        # recién aparcado (promoción normal al acabar un run): sigue siendo espera
        self.assertEqual(s.decide_fire(dict(parked, parkedWakeAt=now - 60), 2, fire, now), 'wait')
        # aviso diferido detrás de un run en marcha: el snapshot no rellena `parkedWakeAt`
        self.assertEqual(s.decide_fire(dict(parked, parkedWakeAt=None), 2, fire, now), 'wait')
        # sin señales pendientes no hay nada atascado
        self.assertEqual(s.decide_fire(parked, 0, fire, now), 'wait')

    def test_wake_skipped_by_done_rest_is_not_stuck(self):
        # 2026-12-10, NSS-1000: un reintento en cola se canceló porque la tarea permanente volvió a `done` (su reposo).
        # El detector lo tomó por atasco y dejó de avisar al CEO hasta el cambio de día UTC.
        now = 10 * 86400 + 3600.0
        st = self.standing(lastWake=dict(status='skipped', reason='issue_terminal_status', at=now - 590))
        self.assertEqual(s.decide_fire(st, 1, dict(at=now - 600), now), 'fire')

    def test_self_heal_unassigned_standing(self):
        now = 10 * 86400 + 3600.0
        un = self.standing(assignedToCeo=False, unassigned=True)
        self.assertEqual(s.decide_fire(un, 1, None, now), 'fire')
        self.assertEqual(s.decide_fire(dict(un, hidden=True), 1, None, now), 'stuck:hidden')
        self.assertEqual(s.decide_fire(dict(un, status='cancelled'), 1, None, now), 'stuck:cancelled')
        self.assertEqual(s.decide_fire(self.standing(assignedToCeo=False, unassigned=False), 1, None, now),
                         'stuck:not_assigned_to_ceo')
        calls = []
        orig = s.api
        s.api = lambda cfg, m, p, b=None: (calls.append((m, p, b)) or (200, {}))
        try:
            cfg = dict(ceoAgentId='ceo')
            pend = [('k', dict(identifier='NSS-5'))]
            self.assertEqual(s.fire_route(cfg, 'unblock', dict(un, id='s1'), pend), (True, 200))
            self.assertEqual([c[0] for c in calls], ['POST', 'PATCH'])
            self.assertEqual(calls[1][1], '/api/issues/s1')
            self.assertEqual({k: calls[1][2][k] for k in ('assigneeAgentId', 'status')}, dict(assigneeAgentId='ceo', status='todo'))
            self.assertIn('NSS-5', calls[1][2]['comment'])
            calls.clear()
            s.fire_route(cfg, 'unblock', dict(self.standing(assignedToCeo=True), id='s1'), pend)
            self.assertEqual([c[1].endswith('/comments') for c in calls[1:]], [True])
        finally:
            s.api = orig

    def test_self_heal_note_in_status(self):
        import tempfile, os
        d = tempfile.mkdtemp()
        os.environ['CEO_SUPERVISOR_STATE_DIR'] = d
        try:
            st = s.empty_state()
            st['lastTickAt'] = 1000.0
            st['selfHealAt'] = [900.0, 1000.0 - 90000]
            status = s.write_status(st, 'act', [], 1000.0)
            self.assertEqual(status['notes'][0]['count'], 1)
            self.assertNotIn('notes', s.write_status(dict(st, selfHealAt=[]), 'act', [], 1000.0))
        finally:
            os.environ.pop('CEO_SUPERVISOR_STATE_DIR', None)


class NewBehaviour(unittest.TestCase):
    def test_c1_busy_blocks_blocked_and_interaction(self):
        mk = dict(id='x1', issueId='i1', kind='ask_user_questions', policy='anyone', addressee=False)
        sim = Sim().tick(snap(issue(status='blocked', agent='a1'), busy=['i1'], interactions=[mk]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])
        sim.tick(snap(issue(status='blocked', agent='a1'), interactions=[mk]), T0 + MIN)
        self.assertEqual(len(sim.pending('unblock', T0 + MIN)), 2)

    def test_i8_only_question_interactions(self):
        mk = dict(id='x1', issueId='i1', kind='request_confirmation', policy='anyone', addressee=False)
        sim = Sim().tick(snap(issue(), busy=['i1'], interactions=[mk]), T0)
        self.assertEqual(sim.pending('unblock', T0), [])

    def test_c2_dispatch_limit(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        e = sim.state['signals'][k]
        e['firstDispatchedAt'] = T0
        e['dispatchCount'] = s.DISPATCH_MAX
        self.assertEqual(sim.pending('unblock', T0 + MIN), [])
        un = s.build_unattended(sim.state, 'shadow', T0 + MIN, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['ceo_timeout'])

    def test_recheck_resets_dispatch_counter(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        e = sim.state['signals'][k]
        e.update(firstDispatchedAt=T0, dispatchCount=3, ack=dict(at=T0, outcome='escalated', cause='other', mode='shadow',
                                                                   recheckAt=T0 + 60))
        sim.tick(snap(issue(status='blocked', agent='')), T0 + 2 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 2 * MIN), [k])
        self.assertEqual(sim.state['signals'][k]['dispatchCount'], 0)

    def test_build_unattended_variants(self):
        cfg = dict(standingIssues={'unblock': dict(identifier='NSS-900')})
        st = s.empty_state()
        st['stuck'] = {'unblock': 'heartbeat.daily_run_limit'}
        st['fireFailures'] = {'merge': 3}
        st['tokenExpiredMtime'] = 5.0
        un = s.build_unattended(st, 'shadow', T0, 2, cfg, None)
        self.assertEqual(sorted(u['reason'] for u in un),
                         ['board_token_expired', 'ceo_stuck', 'config_changed_by_agent', 'fire_failed'])
        # observe: solo config_changed_by_agent
        un = s.build_unattended(st, 'observe', T0, 2, cfg, None)
        self.assertEqual([u['reason'] for u in un], ['config_changed_by_agent'])
        # sinceAt real: el problema persiste, la hora de inicio no se mueve
        first = [u for u in s.build_unattended(st, 'shadow', T0, 0, cfg, None) if u['reason'] == 'ceo_stuck'][0]['sinceAt']
        later = [u for u in s.build_unattended(st, 'shadow', T0 + 3600, 0, cfg, None) if u['reason'] == 'ceo_stuck'][0]['sinceAt']
        self.assertEqual(first, later)
        self.assertEqual(first, s.iso(T0))
        # al resolverse se olvida
        st['stuck'] = {}
        s.build_unattended(st, 'shadow', T0 + 7200, 0, cfg, None)
        self.assertNotIn('stuck:unblock:heartbeat.daily_run_limit', st['since'])

    def test_ceo_timeout_by_time(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = sim.pending('unblock', T0)[0]
        sim.state['signals'][k].update(firstDispatchedAt=T0, dispatchCount=1)
        self.assertEqual(s.build_unattended(sim.state, 'shadow', T0 + 44 * MIN, 0, {}, None), [])
        un = s.build_unattended(sim.state, 'shadow', T0 + 46 * MIN, 0, {}, None)
        self.assertEqual([u['reason'] for u in un], ['ceo_timeout'])

    def test_stale_decisions(self):
        sim = Sim().tick(snap(issue(status='in_review', stage='approval', verdict='pass', heads=['h1'], agent='')), T0)
        rows = [('d1', 'NSS-10', 'i1', 'h1', 'in_review'),   # vigente, mismo head
                ('d2', 'NSS-10', 'i1', 'h0', 'in_review'),   # head distinto
                ('d3', 'NSS-11', 'i2', 'h1', 'in_review'),   # sin señal
                ('d4', 'NSS-12', 'i3', 'h1', 'done')]        # mergeada: caduca sola
        self.assertEqual([d['id'] for d in s.stale_decisions(rows, sim.state)], ['d2', 'd3'])

    def test_classify_decisions(self):
        rows = [
            ('ceo.merge_ready', 'resolved', 'ok', '', '', 5),
            ('ceo.merge_ready', 'resolved', 'hold', '', '', 4),
            ('ceo.merge_ready', 'expired', '', 'target_completed', '', 3),
            ('ceo.merge_ready', 'expired', '', 'time', '', 2),            # no cuenta
            ('ceo.merge_ready', 'resolved', 'ok', '', 'true', 9),         # descartada
            ('ceo.merge_not_ready', 'resolved', 'disagree', '', '', 8),
            ('ceo.merge_not_ready', 'expired', '', 'time', '', 7, 'h1', 'done', 'h1'),  # mergeada con el mismo head
            ('ceo.merge_not_ready', 'expired', '', 'time', '', 6, 'h1', 'done', 'h2'),  # otro head: no cuenta
            ('ceo.merge_not_ready', 'resolved', 'ok', '', '', 1),
        ]
        self.assertEqual(s.classify_decisions(rows),
                         [(8, False), (7, False), (5, True), (4, False), (3, True), (1, True)])


class CliTests(unittest.TestCase):
    def setUp(self):
        import json, os, tempfile
        self.tmp = tempfile.mkdtemp()
        self.json = json
        self.env = dict(os.environ)
        os.environ['HOME'] = self.tmp
        os.environ['CEO_SUPERVISOR_STATE_DIR'] = os.path.join(self.tmp, 'state')
        os.environ['CEO_SUPERVISOR_CONFIG'] = os.path.join(self.tmp, 'config.json')
        os.environ['CEO_SUPERVISOR_AUTH'] = os.path.join(self.tmp, 'auth.json')
        co, ceo = '11111111-1111-1111-1111-111111111111', '22222222-2222-2222-2222-222222222222'
        self.cfg = dict(mode='act', apiBase='http://x', companyId=co, ceoAgentId=ceo, ownerUserId='owner',
                        projects={'33333333-3333-3333-3333-333333333333': 'P'}, standingIssues={})
        json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        json.dump({'credentials': {'http://x': {'token': 'SECRETTOKEN123'}}}, open(os.environ['CEO_SUPERVISOR_AUTH'], 'w'))
        self.body_dir = os.path.join(self.tmp, '.cache', 'ceo-triage', 'run1')
        os.makedirs(self.body_dir)
        self.body = os.path.join(self.body_dir, 'b.md')
        open(self.body, 'w').write('defecto en a.ts:3')
        self.calls = []
        self.policy = {'mode': 'normal', 'stages': [{'id': 's1', 'type': 'review'}, {'id': 's2', 'type': 'approval'}]}
        self.row = ['iid', '33333333-3333-3333-3333-333333333333', 'in_review', 'approval', 'pass', 'owner', ENG, 'b' * 40,
                    json.dumps(self.policy)]
        self.orig = (s.q, s.http_request, s.time.sleep)
        s.q = self.fake_q
        s.http_request = self.fake_http
        s.time.sleep = lambda x: None
        self.http_code = 200
        self.agent_status = 'idle'
        self.after = ['todo', ENG]

    def tearDown(self):
        import os, shutil
        s.q, s.http_request, s.time.sleep = self.orig
        for k in ('CEO_SUPERVISOR_STATE_DIR', 'CEO_SUPERVISOR_CONFIG', 'CEO_SUPERVISOR_AUTH'):
            os.environ.pop(k, None)
        os.environ['HOME'] = self.env.get('HOME', '')
        shutil.rmtree(self.tmp, ignore_errors=True)

    def fake_q(self, sql):
        if 'from agents' in sql:
            return [[self.agent_status]]
        if 'from issues i where' in sql:
            if not self.row:
                return []
            return [self.row if 'coalesce(i.execution_policy::text' in sql else self.row[:8]]
        if 'select status, coalesce(assignee_agent_id' in sql:
            return [self.after]
        return []

    def fake_http(self, method, url, token, body=None, timeout=30):
        self.calls.append((method, url, token, body))
        return self.http_code, {}

    def run_return(self, head='b' * 40, body=None):
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = s.main(['return', 'NSS-10', '--head', head, '--body-file', body or self.body])
        return rc, buf.getvalue()

    def test_return_ok_and_dedupe(self):
        rc, _ = self.run_return()
        self.assertEqual(rc, 0)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][3]['status'], 'todo')  # reinicia la etapa de QA con la misma política
        self.assertEqual(self.calls[0][3]['executionPolicy'], self.policy)
        self.assertEqual((self.calls[0][3]['assigneeAgentId'], self.calls[0][3]['assigneeUserId']), (ENG, None))
        self.assertEqual(self.calls[0][2], 'SECRETTOKEN123')
        rc, _ = self.run_return()  # mismo head: rechazado
        self.assertEqual(rc, 4)
        self.assertEqual(len(self.calls), 1)

    def test_return_guards(self):
        import os
        # fuera de ~/.cache/ceo-triage
        outside = os.path.join(self.tmp, 'x.md')
        open(outside, 'w').write('hola')
        self.assertEqual(self.run_return(body=outside)[0], 4)
        # symlink que escapa
        link = os.path.join(self.body_dir, 'l.md')
        os.symlink(outside, link)
        self.assertEqual(self.run_return(body=link)[0], 4)
        # el propio auth.json y credenciales
        for bad in ('x SECRETTOKEN123 y', 'Authorization: Bearer ' + 'a' * 30, 'ghp_' + 'a' * 30, 'sk-' + 'a' * 30):
            open(self.body, 'w').write(bad)
            self.assertEqual(self.run_return()[0], 4, bad)
        open(self.body, 'w').write('ok')
        # modo
        self.cfg['mode'] = 'shadow'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.assertEqual(self.run_return()[0], 4)
        self.cfg['mode'] = 'act'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        # head ajeno, engineer pausado, etapa, participante
        self.assertEqual(self.run_return(head='c' * 40)[0], 4)
        self.agent_status = 'paused'
        self.assertEqual(self.run_return()[0], 4)
        self.agent_status = 'idle'
        self.row[3] = 'review'
        self.assertEqual(self.run_return()[0], 4)
        self.row[3] = 'approval'
        self.row[5] = 'otro'
        self.assertEqual(self.run_return()[0], 4)
        self.assertEqual(self.calls, [])

    def test_return_http_failure_and_unverified(self):
        self.http_code = 500
        self.assertEqual(self.run_return()[0], 5)
        self.assertEqual(s.read_acks(), [])
        self.http_code = 200
        self.after = ['blocked', ENG]  # escrito pero la verificación no cuadra
        self.assertEqual(self.run_return()[0], 6)
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'return']), 1)

    def test_return_timeout_but_applied(self):
        self.http_code = 0
        rc, _ = self.run_return()
        self.assertEqual(rc, 0)
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'return']), 1)

    def test_return_timeout_not_applied(self):
        self.http_code = 0
        self.after = ['in_review', 'x']
        self.assertEqual(self.run_return()[0], 5)
        self.assertEqual(s.read_acks(), [])

    def test_ack_tombstone(self):
        import io, contextlib
        sim = Sim().tick(snap(issue(status='blocked', agent='')), T0)
        k = list(sim.state['signals'])[0]
        sim.tick(snap(), T0 + 2 * MIN)  # el detector borra la clave
        self.assertIn(k, sim.state['tombstones'])
        saved = dict(sim.state['tombstones'][k])
        sim.state['tombstones'][k]['until'] = s.time.time() + 100  # el ack usa el reloj real
        s.save_state(sim.state)
        run = lambda key: s.main(['ack', key, '--outcome', 'acted', '--cause', 'other'])
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            self.assertEqual(run(k), 0)
            self.assertEqual(run('blocked:zzz:1'), 2)
        lines = s.read_acks()
        self.assertFalse(lines[0].get('stale'))
        self.assertEqual(lines[0]['issueId'], 'i1')
        self.assertTrue(lines[1]['stale'])
        # las lápidas caducan
        sim.state['tombstones'][k] = saved
        sim.tick(snap(), T0 + 2 * MIN + s.TOMBSTONE_SEC + 1)
        self.assertNotIn(k, sim.state['tombstones'])


class BoardCmdTests(unittest.TestCase):
    """merge, cancel-run, decision/ack-decision y vigilancia post-devolución, con q/gh/http sustituidos."""
    IID = 'iid'
    PID = '33333333-3333-3333-3333-333333333333'
    RUN = '55555555-5555-5555-5555-555555555555'
    DID = '66666666-6666-6666-6666-666666666666'

    def setUp(self):
        CliTests.setUp(self)
        self.orig_gh = s.run_gh
        self.json_dumps = self.json.dumps
        s.run_gh = self.fake_gh
        self.gh_calls = []
        self.pr = dict(headRefOid='b' * 40, baseRefName='develop', state='OPEN', mergeable='MERGEABLE', mergeStateStatus='CLEAN',
                       statusCheckRollup=[{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'SUCCESS'},
                                          {'context': 'x', 'state': 'SUCCESS'}])
        self.refs = [['develop']]
        self.hold = False
        self.blockers = False
        self.cur = ['todo', '', 'f']
        self.merge_rc = 0
        self.closed = True
        st = s.empty_state()
        st['mode'] = 'act'
        s.save_state(st)
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict='LISTA', head='b' * 40, kind='merge'))
        self.run_row = ['running', ENG, '200', self.PID, '0', '']
        self.XID = '88888888-8888-8888-8888-888888888888'
        self.AID = '99999999-9999-9999-9999-999999999999'
        self.approval = ['decided', 'merge', 'ceo.merge_approval', 'iid', 'b' * 40, '100']
        self.cfg['capabilities'] = dict(merge='auto')
        import os as _os
        self.json.dump(self.cfg, open(_os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.dec_rows = [[self.DID, 'decided', 'apply', 'ceo.owner_action', 'standing',
                          '{"actions":{"apply":{"issueId":"%s","patch":{"status":"todo"},"expect":{"status":"todo"}}},"issueId":"%s"}'
                          % (self.XID, self.XID), 'NSS-1']]
        self.pr_after = 'OPEN'
        self.pairs = [['b' * 40, 'https://github.com/o/r/pull/7']]
        self.refs_by_repo = None
        self.prs = {}
        self.approvals = {}

    def tearDown(self):
        s.run_gh = self.orig_gh
        CliTests.tearDown(self)

    def fake_gh(self, args, timeout=90):
        self.gh_calls.append(args)
        own = self.prs.get((args[args.index('-R') + 1], args[2]))  # PR concreta (repo, número) o la genérica self.pr
        if args[:2] == ['pr', 'view']:
            if args[-1] == 'state,mergeCommit':
                return 0, self.json.dumps(dict(state=own['state'] if own else self.pr_after)), ''
            return 0, self.json.dumps(own or self.pr), ''
        if own and not self.merge_rc:
            own['state'] = 'MERGED'
        return self.merge_rc, '', 'boom' if self.merge_rc else ''

    def fake_http(self, method, url, token, body=None, timeout=30):
        self.calls.append((method, url, token, body))
        return self.http_code, {}

    def run_return(self, head='b' * 40, body=None):
        return CliTests.run_return(self, head, body)

    def fake_q(self, sql):
        if '/*approval*/' in sql:
            for did, row in self.approvals.items():
                if did in sql:
                    return [row]
            return [self.approval] if self.approval else []
        if '/*ws*/' in sql:
            if self.refs_by_repo is None:
                return self.refs
            return [[r] for repo, refs in self.refs_by_repo.items() if f"'%{repo}%'" in sql for r in refs]
        if '/*hold*/' in sql:
            return [['1']] if self.hold else []
        if '/*blockers*/' in sql:
            return [['1']] if self.blockers else []
        if '/*cur*/' in sql:
            return [self.cur]
        if 'from agents' in sql:
            return [['idle']]
        if 'select status, coalesce(assignee_agent_id' in sql:
            return [self.after]
        if '/*pairs*/' in sql:
            return self.pairs
        if 'from issues i where' in sql:
            if not self.row:
                return []
            return [self.row if 'coalesce(i.execution_policy::text' in sql else self.row[:8]]
        if 'qa_merge_gate_completed' in sql:
            return [['1']] if self.closed else []
        if 'from heartbeat_runs r' in sql:
            return [self.run_row]
        if 'from decisions d' in sql:
            return self.dec_rows
        return []

    def call(self, *argv):
        import io, contextlib
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = s.main(list(argv))
        return rc, buf.getvalue()

    def merge(self, head='b' * 40):
        return self.call('merge', 'NSS-10', '--head', head)[0]

    def merged_calls(self):
        return [c for c in self.gh_calls if c[:2] == ['pr', 'merge']]

    def test_merge_ok(self):
        self.assertEqual(self.merge(), 0)
        self.assertEqual(self.merged_calls(), [['pr', 'merge', '7', '-R', 'o/r', '--merge', '--match-head-commit', 'b' * 40]])
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'merge']), 1)
        self.assertEqual(self.merge(), 4)  # mismo head: no repite
        self.assertEqual(len(self.merged_calls()), 1)

    def test_merge_guards(self):
        import os
        bad = []
        self.cfg['mode'] = 'shadow'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        bad.append(self.merge())
        self.cfg['mode'] = 'act'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        st = s.load_state(); st['mode'] = 'observe'; s.save_state(st)  # el detector degradó a observe
        bad.append(self.merge())
        st['mode'] = 'act'; s.save_state(st)
        bad.append(self.merge(head='c' * 40))  # no es head de QA
        self.row[3] = 'review'
        bad.append(self.merge())
        self.row[3] = 'approval'
        for k, v in (('state', 'MERGED'), ('mergeable', 'CONFLICTING'), ('headRefOid', 'c' * 40)):
            old = self.pr[k]
            self.pr[k] = v
            bad.append(self.merge())
            self.pr[k] = old
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'IN_PROGRESS', 'conclusion': ''}]
        bad.append(self.merge())
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'FAILURE'}]
        bad.append(self.merge())
        self.pr['statusCheckRollup'] = []
        bad.append(self.merge())
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'SUCCESS'}]
        self.pr['baseRefName'] = 'main'
        bad.append(self.merge())
        self.pr['baseRefName'] = 'develop'
        self.pr['mergeable'] = 'UNKNOWN'
        bad.append(self.merge())
        self.pr['mergeable'] = 'MERGEABLE'
        self.refs = []
        bad.append(self.merge())
        self.refs = [['develop']]
        self.hold = True
        bad.append(self.merge())
        self.hold = False
        self.blockers = True
        bad.append(self.merge())
        self.blockers = False
        # veredicto más reciente distinto de LISTA, o con más de 2 h
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict='NO_LISTA', head='b' * 40, kind='merge'))
        bad.append(self.merge())
        self.assertEqual(bad, [4] * len(bad))
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual([a for a in s.read_acks() if a['type'] == 'merge'], [])
        s.append_ack(dict(type='ack', at=s.time.time() - 3 * 3600, issueId='iid', verdict='LISTA', head='b' * 40, kind='merge'))
        self.assertEqual(self.merge(), 4)
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict='LISTA', head='b' * 40, kind='merge'))
        self.assertEqual(self.merge(), 0)

    def test_merge_timeout_but_merged(self):
        self.merge_rc = 124
        self.pr_after = 'MERGED'
        self.assertEqual(self.merge(), 0)
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'merge']), 1)

    def test_capabilities(self):
        import os
        self.cfg['capabilities'] = dict(merge=False, cancelRun=False, **{'return': False})
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.assertEqual(self.merge(), 4)
        self.assertEqual(self.call('cancel-run', self.RUN)[0], 4)
        self.assertEqual(self.run_return()[0], 4)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.merged_calls(), [])
        self.cfg['mode'] = 'shadow'
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.assertFalse(any(s.capabilities(self.cfg).values()))
        self.cfg['mode'] = 'act'
        self.assertEqual(s.capabilities(self.cfg), dict(unblock=True, merge=False, cancelRun=False, decisionApply=True,
                                                         **{'return': False}))


    def test_merge_needs_lista_ack_and_cap(self):
        import os
        os.remove(s.sp('acks.jsonl'))
        self.assertEqual(self.merge(), 4)  # sin veredicto LISTA registrado
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict='LISTA', head='b' * 40, kind='merge'))
        for n in range(s.MERGE_MAX_24H):
            s.append_ack(dict(type='merge', at=s.time.time(), issueId=f'o{n}', head='a' * 40))
        self.assertEqual(self.merge(), 4)
        self.assertEqual(self.merged_calls(), [])

    def test_merge_gh_failure_and_gate_pending(self):
        self.merge_rc = 1
        self.assertEqual(self.merge(), 5)
        self.assertEqual([a for a in s.read_acks() if a['type'] == 'merge'], [])
        self.merge_rc = 0
        self.closed = False
        self.assertEqual(self.merge(), 6)  # escrito, gate sin cerrar: no reintentar
        self.assertEqual(len([a for a in s.read_acks() if a['type'] == 'merge']), 1)
        self.assertEqual(self.merge(), 4)

    def set_merge_cap(self, v):
        import os
        self.cfg['capabilities'] = dict(merge=v)
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))

    def approved(self, did=None, head='b' * 40):
        return self.call('merge', 'NSS-10', '--head', head, '--approved-decision', did or self.AID)[0]

    def test_capability_tristate(self):
        for given, want in ((None, 'approval'), (True, 'auto'), ('auto', 'auto'), ('approval', 'approval'),
                            (False, False), ('si', False)):
            cfg = dict(self.cfg, mode='act', capabilities={} if given is None else dict(merge=given))
            self.assertEqual(s.capabilities(cfg)['merge'], want, given)

    def test_approval_cap_requires_decision(self):
        self.set_merge_cap('approval')
        self.assertEqual(self.merge(), 4)
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual(self.approved(), 0)
        self.assertEqual(len(self.merged_calls()), 1)
        self.assertEqual([a['approvalId'] for a in s.read_acks() if a['type'] == 'merge'], [self.AID])

    def test_approval_decision_guards(self):
        self.set_merge_cap('approval')
        good = list(self.approval)
        for bad in (['open'] + good[1:], [good[0], 'hold'] + good[2:], good[:2] + ['ceo.owner_action'] + good[3:],
                    good[:3] + ['otra'] + good[4:], good[:4] + ['c' * 40, '100'], good[:5] + [str(s.APPROVAL_MAX_AGE + 5)]):
            self.approval = bad
            self.assertEqual(self.approved(), 4, bad)
        self.approval = None
        self.assertEqual(self.approved(), 4)
        self.assertEqual(self.merged_calls(), [])
        self.approval = good
        self.assertEqual(self.approved(), 0)
        # ya usada
        self.assertEqual(self.approved(), 4)
        self.assertEqual(len(self.merged_calls()), 1)

    def test_approval_relaxes_verdict_age_but_keeps_guards(self):
        import os
        self.set_merge_cap('approval')
        os.remove(s.sp('acks.jsonl'))
        s.append_ack(dict(type='ack', at=s.time.time() - 10 * 3600, issueId='iid', verdict='LISTA', head='b' * 40, kind='merge'))
        self.assertEqual(self.approved(), 0)
        self.assertEqual(len(self.merged_calls()), 1)

    def test_approval_keeps_ci_guard(self):
        self.set_merge_cap('approval')
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'FAILURE'}]
        self.assertEqual(self.approved(), 4)
        self.assertEqual(self.merged_calls(), [])

    def test_approval_needs_lista_on_same_head(self):
        import os
        self.set_merge_cap('approval')
        os.remove(s.sp('acks.jsonl'))
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict='NO_LISTA', head='b' * 40, kind='merge'))
        self.assertEqual(self.approved(), 4)

    def test_stale_decisions_merge_approval(self):
        st = dict(signals={'k': dict(kind='merge', issueId='i1', detail=dict(heads=['h1']))})
        rows = [('d1', 'NSS-1', 'i1', 'h1', 'in_review', 'ceo.merge_approval'),
                ('d2', 'NSS-1', 'i1', 'h0', 'in_review', 'ceo.merge_approval'),
                ('d3', 'NSS-2', 'i9', 'h1', 'in_review', 'ceo.merge_approval')]
        self.assertEqual([d['id'] for d in s.stale_decisions(rows, st)], ['d2', 'd3'])

    # ---- tareas con varias PRs (backend + frontend): una Decisión, un veredicto y un merge por PR
    BE, FE = 'a' * 40, 'c' * 40
    AID_BE, AID_FE = '99999999-9999-9999-9999-999999999998', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'

    def two_prs(self, order):
        """Backend (o/be#283, base academy) y frontend (o/fe#211, base develop), cada uno con su aprobación y su LISTA.
        `order`: la aprobación del frontend lleva metadata.after = [head del backend]."""
        import os
        self.set_merge_cap('approval')
        self.row[7] = f'{self.BE},{self.FE}'
        self.pairs = [[self.BE, 'https://github.com/o/be/pull/283'], [self.FE, 'https://github.com/o/fe/pull/211']]
        self.refs_by_repo = {'o/be': ['academy'], 'o/fe': ['develop']}
        self.prs = {('o/be', '283'): dict(self.pr, headRefOid=self.BE, baseRefName='academy'),
                    ('o/fe', '211'): dict(self.pr, headRefOid=self.FE, baseRefName='develop')}
        os.remove(s.sp('acks.jsonl'))
        for head in (self.BE, self.FE):
            self.ack_verdict('LISTA', head)
        self.approvals = {
            self.AID_BE: ['decided', 'merge', 'ceo.merge_approval', 'iid', self.BE, '100'],
            self.AID_FE: ['decided', 'merge', 'ceo.merge_approval', 'iid', self.FE, '100',
                          self.json.dumps([self.BE] if order else [])]}

    def ack_verdict(self, verdict, head=None):
        s.append_ack(dict(type='ack', at=s.time.time(), issueId='iid', verdict=verdict, kind='merge', **({'head': head} if head else {})))

    def merged_prs(self):
        return [(c[4], c[2]) for c in self.merged_calls()]

    def test_two_prs_without_order_merge_in_any_order_with_their_own_approval(self):
        self.two_prs(order=False)
        # el último ack de la tarea es el del frontend: aun así el backend se mergea (el veredicto es por PR)
        self.assertEqual(self.approved(self.AID_FE, self.FE), 0)
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)
        self.assertEqual(self.merged_prs(), [('o/fe', '211'), ('o/be', '283')])
        self.assertEqual([(a['pr'], a['approvalId']) for a in s.read_acks() if a['type'] == 'merge'],
                         [(211, self.AID_FE), (283, self.AID_BE)])

    def test_approval_of_one_pr_does_not_cover_the_other(self):
        self.two_prs(order=False)
        self.assertEqual(self.approved(self.AID_BE, self.FE), 4)
        self.assertEqual(self.approved(self.AID_FE, self.BE), 4)
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)
        self.assertEqual(self.merged_prs(), [('o/be', '283')])

    def test_each_pr_is_checked_on_its_own_repo_base_head_and_mergeability(self):
        self.two_prs(order=False)
        self.prs[('o/fe', '211')]['baseRefName'] = 'academy'  # la base del backend no vale para el repo del frontend
        self.assertEqual(self.approved(self.AID_FE, self.FE), 4)
        self.prs[('o/fe', '211')]['baseRefName'] = 'develop'
        self.prs[('o/fe', '211')]['mergeable'] = 'CONFLICTING'
        self.assertEqual(self.approved(self.AID_FE, self.FE), 4)
        self.prs[('o/fe', '211')]['mergeable'] = 'MERGEABLE'
        self.prs[('o/be', '283')]['headRefOid'] = 'd' * 40  # el backend avanzó tras la aprobación: head desactualizado
        self.assertEqual(self.approved(self.AID_BE, self.BE), 4)
        self.assertEqual(self.approved(self.AID_BE, 'e' * 40), 4)  # y un head que QA no revisó
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual(self.approved(self.AID_FE, self.FE), 0)  # los problemas de una PR no bloquean a la otra
        self.prs[('o/be', '283')]['headRefOid'] = self.BE
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)
        self.assertEqual(self.merged_prs(), [('o/fe', '211'), ('o/be', '283')])

    def test_dependent_pr_waits_for_the_one_it_depends_on(self):
        self.two_prs(order=True)
        rc, out = self.call('merge', 'NSS-10', '--head', self.FE, '--approved-decision', self.AID_FE)
        self.assertEqual(rc, 4)
        self.assertEqual([(w['repo'], w['pr'], w['state']) for w in self.json.loads(out)['waitingFor']], [('o/be', 283, 'OPEN')])
        self.assertEqual((self.merged_calls(), [a for a in s.read_acks() if a['type'] == 'merge']), ([], []))
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)  # el backend no depende de nadie
        self.assertEqual(self.approved(self.AID_FE, self.FE), 0)  # la aprobación del frontend sigue vigente: no se gastó
        self.assertEqual(self.merged_prs(), [('o/be', '283'), ('o/fe', '211')])

    def test_after_flag_and_invalid_prerequisites(self):
        self.two_prs(order=False)
        self.set_merge_cap('auto')
        merge = lambda *extra: self.call('merge', 'NSS-10', '--head', self.FE, *extra)[0]
        self.assertEqual(merge('--after', self.BE), 4)  # backend aún OPEN
        for bad in (self.FE, 'e' * 40, 'zz'):  # sí misma, head que no es de la tarea, no es un sha
            self.assertEqual(merge('--after', bad), 4)
        self.prs[('o/be', '283')].update(state='MERGED', baseRefName='otra-rama')  # mergeada, pero no en la rama de integración
        self.assertEqual(merge('--after', self.BE), 4)
        self.assertEqual(self.merged_calls(), [])
        self.prs[('o/be', '283')]['baseRefName'] = 'academy'
        self.assertEqual(merge('--after', self.BE), 0)
        self.assertEqual(self.merged_prs(), [('o/fe', '211')])

    def test_verdict_is_per_pr_and_a_sibling_not_lista_blocks(self):
        self.two_prs(order=False)
        self.ack_verdict('NO_LISTA', self.FE)  # el frontend tiene un defecto: no se mergea solo el backend
        self.assertEqual(self.approved(self.AID_BE, self.BE), 4)
        self.ack_verdict('LISTA', self.FE)
        self.ack_verdict('NO_REVISADA')  # veredicto posterior sin head: invalida a ambas
        self.assertEqual(self.approved(self.AID_BE, self.BE), 4)
        self.assertEqual(self.approved(self.AID_FE, self.FE), 4)
        self.assertEqual(self.merged_calls(), [])
        self.ack_verdict('LISTA', self.BE)
        self.ack_verdict('LISTA', self.FE)
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)

    def test_pr_without_its_own_lista_cannot_merge(self):
        import os
        self.two_prs(order=False)
        os.remove(s.sp('acks.jsonl'))
        self.ack_verdict('LISTA', self.BE)  # el frontend no tiene veredicto
        self.assertEqual(self.approved(self.AID_FE, self.FE), 4)
        self.assertEqual(self.approved(self.AID_BE, self.BE), 0)

    def test_pending_detail_has_one_entry_and_verdict_per_pr(self):
        be, fe = 'https://github.com/o/be/pull/283', 'https://github.com/o/fe/pull/211'
        self.assertEqual(s.pr_list([self.BE, self.FE], [be, fe]),
                         [dict(head=self.BE, url=be, repo='o/be', pr=283), dict(head=self.FE, url=fe, repo='o/fe', pr=211)])
        self.assertEqual(s.pr_list([self.BE, self.FE], [be]),  # urls sin alinear: no se adivina
                         [dict(head=self.BE, url=None, repo=None, pr=None), dict(head=self.FE, url=None, repo=None, pr=None)])
        ack = lambda iid, v, h, d: dict(type='ack', issueId=iid, verdict=v, head=h, decisionId=d)
        acks = [ack('iid', 'LISTA', self.BE, 'd1'), ack('iid', 'LISTA', self.FE, 'd2'), ack('iid', 'NO_LISTA', self.BE, 'd3'),
                ack('otra', 'LISTA', self.FE, 'd4'), ack('iid', 'LISTA', 'f' * 40, 'd5'), dict(type='ack', issueId='iid')]
        self.assertEqual(s.head_verdicts(acks, 'iid', [self.BE, self.FE]),
                         {self.BE: dict(verdict='NO_LISTA', decisionId='d3'), self.FE: dict(verdict='LISTA', decisionId='d2')})

    def test_stale_decisions_one_per_pr(self):
        st = dict(signals={'k': dict(kind='merge', issueId='i1', detail=dict(heads=['h1', 'h2']))})
        rows = [('d1', 'NSS-1', 'i1', 'h1', 'in_review', 'ceo.merge_approval'),
                ('d2', 'NSS-1', 'i1', 'h2', 'in_review', 'ceo.merge_ready'),     # una merge_ready por PR: vigente
                ('d3', 'NSS-1', 'i1', 'h1,h2', 'in_review', 'ceo.merge_ready'),
                ('d4', 'NSS-1', 'i1', 'h2,h9', 'in_review', 'ceo.merge_ready'),  # h9 ya no es head de QA
                ('d5', 'NSS-1', 'i1', '', 'in_review', 'ceo.merge_ready')]
        self.assertEqual([d['id'] for d in s.stale_decisions(rows, st)], ['d4', 'd5'])

    def test_stale_head_verdict_cannot_mask_a_headless_veto(self):
        self.two_prs(order=False)
        self.ack_verdict('NO_REVISADA')            # veto sin head
        self.ack_verdict('LISTA', 'f' * 40)        # ack de un head ya retirado: no lo tapa
        self.assertEqual(self.approved(self.AID_BE, self.BE), 4)
        self.assertEqual(self.merged_calls(), [])

    def test_stale_decisions_dependent_approval_with_retired_after(self):
        st = dict(signals={'k': dict(kind='merge', issueId='i1', detail=dict(heads=['h1', 'h2']))})
        rows = [('d1', 'N', 'i1', 'h2', 'in_review', 'ceo.merge_approval', '["h1"]'),   # previa vigente
                ('d2', 'N', 'i1', 'h2', 'in_review', 'ceo.merge_approval', '["h0"]'),   # previa cambiada
                ('d3', 'N', 'i1', 'h2', 'in_review', 'ceo.merge_approval', 'null'),
                ('d4', 'N', 'i1', 'h2', 'in_review', 'ceo.merge_approval', '{"x":1}'),
                ('d5', 'N', 'i1', 'h2', 'in_review', 'ceo.merge_approval', '[1]')]
        self.assertEqual([d['id'] for d in s.stale_decisions(rows, st)], ['d2', 'd4', 'd5'])

    def test_gh_json_that_is_not_an_object_is_a_controlled_failure(self):
        self.two_prs(order=True)
        orig = self.fake_gh
        s.run_gh = lambda args, timeout=90: (0, 'null', '') if args[2] == '283' else orig(args, timeout)
        self.assertEqual(self.approved(self.AID_FE, self.FE), 5)   # PR previa
        s.run_gh = lambda args, timeout=90: (0, '[]', '')
        self.assertEqual(self.approved(self.AID_BE, self.BE), 5)   # la propia PR
        self.assertEqual(self.merged_calls(), [])

    def test_decision_view_and_classify_merge_approval(self):
        row = (self.AID, 'decided', 'merge', 'ceo.merge_approval', 'x', '{"issueId":"iid","identifier":"NSS-10","head":"%s"}' % ('b' * 40), 'NSS-10')
        v = s.decision_view(row, set(), set(), None, 'approval')
        self.assertTrue(v['executable'])
        self.assertEqual(v['action']['command'], 'merge')
        self.assertFalse(v['action']['createTasks'])
        vt = s.decision_view(row[:2] + ('merge_tasks',) + row[3:], set(), set(), None, 'approval')
        self.assertTrue(vt['executable'])
        self.assertTrue(vt['action']['createTasks'])
        self.assertFalse(s.decision_view(row, set(), set(), None, False)['executable'])
        self.assertFalse(s.decision_view(row[:2] + ('hold',) + row[3:], set(), set(), None, 'approval')['executable'])
        self.assertEqual(s.classify_decisions([('ceo.merge_approval', 'decided', 'merge', '', '', 2),
                                               ('ceo.merge_approval', 'decided', 'hold', '', '', 1)]),
                         [(2, True), (1, False)])

    def test_cancel_run_ok_and_guards(self):
        rc, _ = self.call('cancel-run', self.RUN)
        self.assertEqual(rc, 0)
        self.assertEqual(self.calls[0][:2], ('POST', f'http://x/api/heartbeat-runs/{self.RUN}/cancel'))
        self.assertEqual(self.calls[0][2], 'SECRETTOKEN123')
        self.assertEqual(self.call('cancel-run', self.RUN)[0], 4)  # ya cancelado
        self.calls.clear()
        other = '77777777-7777-7777-7777-777777777777'
        for row in (['queued', ENG, '300', self.PID, '0', ''], ['running', ENG, '100', self.PID, '0', ''],
                    ['running', ENG, '300', self.PID, '2', ''], ['running', ENG, '300', 'otro', '0', ''],
                    ['running', self.cfg['ceoAgentId'], '300', self.PID, '0', '']):
            self.run_row = row
            self.assertEqual(self.call('cancel-run', other)[0], 4, row)
        self.run_row = ['running', ENG, '300', self.PID, '0', '4242']
        orig = s.live_descendants
        s.live_descendants = lambda p: [4300]  # el run tiene un flock/ssh hijo vivo
        try:
            self.assertEqual(self.call('cancel-run', other)[0], 4)
        finally:
            s.live_descendants = orig
        self.assertEqual(self.call('cancel-run', 'zz')[0], 4)
        self.assertEqual(self.calls, [])

    def test_cancel_run_mode_cap_and_http_error(self):
        for n in range(s.CANCEL_MAX_24H):
            s.append_ack(dict(type='cancel_run', at=s.time.time(), runId=f'r{n}'))
        self.assertEqual(self.call('cancel-run', self.RUN)[0], 4)
        os_ack = s.sp('acks.jsonl')
        open(os_ack, 'w').write('')
        self.http_code = 500
        self.assertEqual(self.call('cancel-run', self.RUN)[0], 5)
        self.assertEqual([a for a in s.read_acks() if a['type'] == 'cancel_run'], [])
        st = s.load_state(); st['mode'] = 'shadow'; s.save_state(st)
        self.http_code = 200
        self.assertEqual(self.call('cancel-run', self.RUN)[0], 4)

    def test_decision_and_ack_idempotent(self):
        rc, o = self.call('decision', self.DID)
        v = self.json.loads(o)
        self.assertEqual(rc, 0)
        self.assertTrue(v['executable'])
        self.assertEqual(v['action']['patch']['status'], 'todo')
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'acted')[0], 0)
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'acted')[0], 2)
        v = self.json.loads(self.call('decision', self.DID)[1])
        self.assertTrue(v['acked'])
        self.assertFalse(v['executable'])

    def test_decision_self_skip_not_executable(self):
        for chosen in ('self', 'skip'):
            self.dec_rows[0][2] = chosen
            v = self.json.loads(self.call('decision', self.DID)[1])
            self.assertFalse(v['executable'], chosen)
        self.dec_rows[0][1:3] = ['expired', '']
        self.assertFalse(self.json.loads(self.call('decision', self.DID)[1])['executable'])
        self.dec_rows = []
        self.assertEqual(self.call('decision', self.DID)[0], 2)
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'noop')[0], 2)

    def test_decision_revalidation(self):
        view = lambda: self.json.loads(self.call('decision', self.DID)[1])
        self.assertTrue(view()['executable'])
        self.cur = ['blocked', '', 'f']  # la tarea cambió
        self.assertFalse(view()['executable'])
        self.cur = ['todo', '', 't']  # run vivo
        self.assertIn('run_vivo', view()['reason'])
        self.cur = ['todo', '', 'f']
        base = self.json.loads(self.dec_rows[0][5])
        for mut in (lambda a: a['patch'].update(status='in_review'), lambda a: a['patch'].update(executionPolicy=None),
                    lambda a: a.update(issueId='99999999-9999-9999-9999-999999999999'), lambda a: a.update(extra=1)):
            md = self.json.loads(self.json.dumps(base))
            mut(md['actions']['apply'])
            self.dec_rows[0][5] = self.json.dumps(md)
            self.assertFalse(view()['executable'])
        self.dec_rows[0][5] = self.json.dumps(base)
        self.assertTrue(view()['executable'])
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'claimed')[0], 0)
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'claimed')[0], 2)
        self.assertFalse(view()['executable'])
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'acted')[0], 0)
        self.cfg['capabilities'] = dict(decisionApply=False)
        self.json.dump(self.cfg, open(__import__('os').environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        self.assertFalse(view()['executable'])

    def test_decision_signal_lifecycle_and_routing(self):
        dec = [('d1', 'NSS-1', int(T0), 'ceo.owner_action', 'i1'), ('d2', 'NSS-2', int(T0), 'ceo.merge_approval', 'i1')]
        sn = snap(issue())
        sn['decided'] = dec
        sim = Sim(mode='act').tick(sn, T0)
        self.assertIn('decision:d1', sim.pending('unblock', T0))
        self.assertIn('decision:d2', sim.pending('merge', T0))
        self.assertNotIn('decision:d2', sim.pending('unblock', T0))
        sim.acks.append(dict(type='decision_ack', decisionId='d1', outcome='claimed'))
        sim.tick(sn, T0 + 60)
        self.assertIn('decision:d1', sim.pending('unblock', T0 + 60))
        sim.acks.append(dict(type='decision_ack', decisionId='d1', outcome='acted'))
        sim.tick(sn, T0 + 120)
        self.assertNotIn('decision:d1', sim.state['signals'])
        self.assertIn('decision:d2', sim.state['signals'])

    def test_pending_lists_decision_first_with_view(self):
        st = s.empty_state()
        st['mode'] = 'act'
        st['lastTickAt'] = s.time.time()
        base = dict(route='unblock', issueId=self.XID, identifier='NSS-1', project='P', status='blocked', title='t',
                    assigneeAgentId='a', ack=None, looped=False, dueAt=0, firstDispatchedAt=None, dispatchCount=0)
        st['signals']['stall:x'] = dict(base, kind='stall', firstSeen=1.0, detail=dict(heads=[]))
        st['signals'][f'decision:{self.DID}'] = dict(base, kind='decision', firstSeen=2.0, detail=dict(decisionId=self.DID))
        s.save_state(st)
        rc, o = self.call('pending', '--route', 'unblock')
        sigs = self.json.loads(o)['signals']
        self.assertEqual([x['kind'] for x in sigs], ['decision', 'stall'])
        v = sigs[0]['detail']['decision']
        self.assertTrue(v['executable'])
        self.assertEqual(v['chosenOptionId'], 'apply')
        self.assertEqual(self.call('ack-decision', self.DID, '--outcome', 'acted')[0], 0)
        sigs = self.json.loads(self.call('pending', '--route', 'unblock')[1])['signals']
        self.assertEqual([x['kind'] for x in sigs], ['stall'])

    def test_legacy_no_expect_executable_rule(self):
        md = self.json.loads(self.dec_rows[0][5])
        del md['actions']['apply']['expect']
        self.dec_rows[0][5] = self.json.dumps(md)
        view = lambda: self.json.loads(self.call('decision', self.DID)[1])
        self.cur = ['blocked', ENG, 'f']
        v = view()
        self.assertTrue(v['executable'])
        self.assertEqual(v['legacyReason'], 'legacy_no_expect')
        self.cur = ['blocked', '', 'f']  # sin agente
        self.assertFalse(view()['executable'])
        self.cur = ['todo', ENG, 'f']
        self.assertFalse(view()['executable'])
        self.cur = ['blocked', ENG, 't']  # run vivo
        self.assertIn('run_vivo', view()['reason'])

    def test_decisions_unapplied_and_return_stuck(self):
        st = s.empty_state()
        st['signals']['decision:d1'] = dict(kind='decision', route='unblock', issueId='x', identifier='NSS-1', ack=None, looped=False,
                                            firstSeen=1000.0, dueAt=1000.0, firstDispatchedAt=1000.0, dispatchCount=1,
                                            detail=dict(decisionId='d1'))
        self.assertEqual(s.build_unattended(st, 'act', 1000.0 + 29 * 60, 0, {}, None), [])
        un = s.build_unattended(st, 'act', 1000.0 + 31 * 60, 0, {}, None)
        self.assertEqual([(u['identifier'], u['reason']) for u in un], [('NSS-1', 'decision_unapplied')])
        st = s.empty_state()
        st['qaWatch']['i1'] = dict(identifier='NSS-9', head='a' * 40, returnedAt=1000.0, inReviewAt=None, missing=False)
        s.update_qa_watch(st, {'i1': dict(status='blocked', ok=False, verdict='pass', fpr=False)}, 2000.0)
        un = s.build_unattended(st, 'act', 2000.0, 0, {}, None)
        self.assertEqual([(u['identifier'], u['reason']) for u in un], [('NSS-9', 'return_stuck')])
        s.update_qa_watch(st, {'i1': dict(status='in_progress', ok=False, verdict='pass', fpr=True)}, 2100.0)
        self.assertTrue(st['qaWatch']['i1']['stuck'])
        st['secretKeys'] = ['ANTHROPIC_OAUTH_TOKEN']
        reasons = [u['reason'] for u in s.build_unattended(st, 'observe', 2100.0, 0, {}, None)]
        self.assertIn('secret_in_adapter_config', reasons)

    def test_decision_wake_is_not_a_problem_for_fire(self):
        st = dict(route='unblock', status='done', live=True, assignedToCeo=True, hidden=False,
                  lastWake=dict(status='queued', reason='decision_decided', at=500), lastRunAt=None)
        self.assertEqual(s.decide_fire(st, 1, dict(at=100, noRun=0), 1000), 'wait')
        st.update(live=False, lastWake=dict(status='completed', reason='decision_decided', at=500), lastRunAt=600)
        self.assertEqual(s.decide_fire(st, 1, dict(at=100, noRun=0), 1000), 'fire')

    def test_report_counts_merged(self):
        cls = s.classify_decisions([('ceo.merged', 'decided', 'ok', '', '', 5), ('ceo.merged', 'decided', 'disagree', '', '', 4),
                                    ('ceo.merged', 'expired', '', '', '', 3), ('ceo.merged', 'decided', 'ok', '', 'true', 2)])
        self.assertEqual(cls, [(5, True), (4, False), (3, True)])

    def test_qa_watch_after_return(self):
        t = 1000.0
        st = s.empty_state()
        st['qaWatch']['i1'] = dict(identifier='NSS-9', head='a' * 40, returnedAt=t, inReviewAt=None, missing=False)
        W = lambda **k: {'i1': dict(dict(status='in_review', ok=False, verdict=''), **k)}
        s.update_qa_watch(st, W(status='in_progress'), t + 60)
        self.assertIsNone(st['qaWatch']['i1']['inReviewAt'])
        s.update_qa_watch(st, W(), t + 120)  # entra en in_review
        s.update_qa_watch(st, W(), t + 120 + 14 * 60)
        self.assertFalse(st['qaWatch']['i1']['missing'])
        s.update_qa_watch(st, W(), t + 120 + 16 * 60)
        self.assertTrue(st['qaWatch']['i1']['missing'])
        un = s.build_unattended(st, 'act', t + 2000, 0, {}, None)
        self.assertEqual([(u['identifier'], u['reason']) for u in un], [('NSS-9', 'qa_missing_after_return')])
        s.update_qa_watch(st, W(ok=True), t + 3000)  # QA montada: se limpia
        self.assertEqual(st['qaWatch'], {})
        self.assertEqual(s.build_unattended(st, 'act', t + 3000, 0, {}, None), [])

    def test_qa_watch_cleanup(self):
        t = 1000.0
        for w, now in ((dict(status='done', ok=False, verdict=''), t + 10), (dict(status='in_review', ok=False, verdict='fail'), t + 10),
                       (None, t + s.QA_WATCH_DAYS * 86400 + 1)):
            st = s.empty_state()
            st['qaWatch']['i1'] = dict(identifier='NSS-9', head='a', returnedAt=t, inReviewAt=None, missing=False)
            s.update_qa_watch(st, {'i1': w} if w else {}, now)
            self.assertEqual(st['qaWatch'], {})

    def test_return_records_watch(self):
        self.row = ['iid', self.PID, 'in_review', 'approval', 'pass', 'owner', ENG, 'b' * 40,
                    self.json.dumps({'stages': [{'type': 'review'}, {'type': 'approval'}]})]
        rc, _ = CliTests.run_return(self)
        self.assertEqual(rc, 0)
        w = s.load_state()['qaWatch']['iid']
        self.assertEqual((w['identifier'], w['head'], w['missing']), ('NSS-10', 'b' * 40, False))


class WakeReduction(unittest.TestCase):
    """B3 (pausa por fallos de run) y B2 (espera por clave sin despertar al CEO). Puro, sin E/S."""
    def run_(self, i, status, t, err=None, tokens=100):
        return dict(id=f'r{i}', status=status, errorCode=err, createdAt=t, finishedAt=t + 4, tokens=tokens)

    def test_b3_two_failures_back_off_and_success_resets(self):
        st = s.empty_state()
        f1 = self.run_(1, 'failed', 1000, 'acpx_turn_failed', 0)
        b = s.update_route_backoff(st, 'merge', dict(runs=[f1]), 1010)
        self.assertEqual((b['failures'], s.backoff_active(b, 1010)), (1, False))  # un fallo aislado no pausa
        f2 = self.run_(2, 'failed', 1300, 'acpx_turn_failed', 0)
        b = s.update_route_backoff(st, 'merge', dict(runs=[f1, f2]), 1310)
        self.assertEqual(b['failures'], 2)
        self.assertTrue(s.backoff_active(b, 1310 + 29 * MIN))
        self.assertFalse(s.backoff_active(b, 1304 + 30 * MIN + 1))  # 30 min tras el fin del último fallo
        f3 = self.run_(3, 'failed', 5000, 'acpx_turn_failed', 0)
        f4 = self.run_(4, 'succeeded', 5000 + 5 * 3600, tokens=0)  # run «correcto» sin tokens cuenta como fallo
        b = s.update_route_backoff(st, 'merge', dict(runs=[f1, f2, f3, f4]), 20000)
        self.assertEqual(b['failures'], 4)
        self.assertEqual(b['nextAt'] - (f4['finishedAt']), 120 * MIN)  # tope 120
        ok = self.run_(5, 'succeeded', 30000)
        b = s.update_route_backoff(st, 'merge', dict(runs=[f1, f2, f3, f4, ok]), 30100)
        self.assertEqual((b['failures'], b['nextAt'], s.backoff_active(b, 30100)), (0, 0, False))
        # cancelados son neutros
        s.update_route_backoff(st, 'merge', dict(runs=[self.run_(6, 'cancelled', 31000, 'issue_terminal_status')]), 31100)
        self.assertEqual(st['backoff']['merge']['failures'], 0)

    def test_b3_status_note(self):
        import tempfile, os
        os.environ['CEO_SUPERVISOR_STATE_DIR'] = tempfile.mkdtemp()
        try:
            st = s.empty_state()
            st['lastTickAt'] = 5000.0
            st['backoff'] = dict(merge=dict(failures=3, seenAt=1, nextAt=6000.0, lastError='acpx_turn_failed'))
            n = s.write_status(st, 'act', [], 5000.0)['notes'][0]
            self.assertEqual((n['kind'], n['route'], n['consecutiveFailures']), ('route_backoff', 'merge', 3))
            self.assertIn('nextFireAt', n)
            self.assertNotIn('notes', s.write_status(st, 'act', [], 7000.0))
        finally:
            os.environ.pop('CEO_SUPERVISOR_STATE_DIR', None)

    def waiting_sim(self):
        sim = Sim().tick(snap(issue(status='blocked', agent='a1')), T0)
        (k,) = sim.pending('unblock', T0)
        e = sim.state['signals'][k]
        e['ack'] = dict(at=T0, outcome='noop', cause='run_timeout_waiting', mode='act', recheckAt=T0 + 15 * MIN,
                        wait=True, waitN=1, fp=e['fp'])
        return sim, k

    def test_b2_wait_ack_classification(self):
        self.assertTrue(s.is_wait_ack('noop', 'run_timeout_waiting', 100, ''))
        self.assertTrue(s.is_wait_ack('noop', 'other', 100, 'run vivo'))
        self.assertTrue(s.is_wait_ack('noop', 'merge_ready', 100, 'check pendiente: ci'))
        self.assertFalse(s.is_wait_ack('noop', 'run_timeout_waiting', None, ''))  # sin recheck: no es espera
        self.assertFalse(s.is_wait_ack('acted', 'run_timeout_waiting', 100, ''))
        self.assertFalse(s.is_wait_ack('noop', 'other', 100, 'nada'))
        self.assertEqual([s.wait_backoff_sec(n) // 60 for n in (1, 2, 3, 4, 9)], [15, 30, 60, 120, 120])

    def test_b2_wait_suppresses_until_timer(self):
        sim, k = self.waiting_sim()
        same = snap(issue(status='blocked', agent='a1'))
        sim.tick(same, T0 + 10 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 10 * MIN), [])
        sim.tick(same, T0 + 16 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 16 * MIN), [k])  # venció el temporizador
        # 2.ª espera seguida: 30 min aunque el recheck pedido sea menor
        sim.state['signals'][k]['ack'] = dict(at=T0 + 16 * MIN, outcome='noop', cause='run_timeout_waiting', mode='act',
                                              recheckAt=T0 + 20 * MIN, wait=True, waitN=2, fp=sim.state['signals'][k]['fp'])
        sim.tick(same, T0 + 40 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 40 * MIN), [])
        sim.tick(same, T0 + 47 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 47 * MIN), [k])

    def test_b2_changed_state_or_new_signal_refires(self):
        sim, k = self.waiting_sim()
        changed = snap(issue(status='blocked', agent='a1'))
        changed['lastRuns'] = {'i1': 'r9:failed'}  # terminó un run de la tarea
        sim.tick(changed, T0 + 2 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 2 * MIN), [k])
        sim, k = self.waiting_sim()
        sim.tick(snap(issue(status='blocked', agent='a1'), issue(iid='i2', ident='NSS-11', status='blocked', agent='a1')), T0 + 2 * MIN)
        self.assertEqual(len(sim.pending('unblock', T0 + 2 * MIN)), 1)  # solo la nueva; la esperada sigue suprimida
        self.assertNotIn(k, sim.pending('unblock', T0 + 2 * MIN))

    def test_b2_non_wait_noop_keeps_old_behaviour(self):
        sim, k = self.waiting_sim()
        e = sim.state['signals'][k]
        e['ack'] = dict(at=T0, outcome='noop', cause='other', mode='act', recheckAt=T0 + 5 * MIN)
        sim.tick(snap(issue(status='blocked', agent='a1')), T0 + 6 * MIN)
        self.assertEqual(sim.pending('unblock', T0 + 6 * MIN), [k])


class DirectMerge(unittest.TestCase):
    """B1. Reutiliza el andamiaje de BoardCmdTests (q/gh/http sustituidos) sin heredar sus tests."""
    IID, PID, RUN, DID = BoardCmdTests.IID, BoardCmdTests.PID, BoardCmdTests.RUN, BoardCmdTests.DID
    KEY = 'decision:' + BoardCmdTests.DID
    fake_gh = BoardCmdTests.fake_gh
    fake_http = BoardCmdTests.fake_http
    fake_q = BoardCmdTests.fake_q
    merged_calls = BoardCmdTests.merged_calls
    run_return = BoardCmdTests.run_return
    call = BoardCmdTests.call

    def tearDown(self):
        BoardCmdTests.tearDown(self)

    def setUp(self):
        BoardCmdTests.setUp(self)
        self.dec_rows = [[self.DID, 'decided', 'merge', 'ceo.merge_approval', 'standing',
                          self.json.dumps(dict(issueId='iid', identifier='NSS-10', head='b' * 40, repo='o/r', pr=7)), 'NSS-1']]
        self.approval = ['decided', 'merge', 'ceo.merge_approval', 'iid', 'b' * 40, '100']
        self.approvals = {self.DID: self.approval}
        self.entry = dict(kind='decision', ack=None, identifier='NSS-10',
                          detail=dict(decisionId=self.DID, ruleKey='ceo.merge_approval'))

    def go(self, mode):
        return s.run_direct_merges(self.cfg, mode, [(self.KEY, self.entry)], s.time.time())

    def acks(self, t):
        return [a for a in s.read_acks() if a['type'] == t]

    def test_shadow_logs_and_does_not_merge(self):
        self.assertEqual(self.go('shadow'), set())  # nada resuelto: el CEO sigue siendo avisado
        self.assertEqual(self.merged_calls(), [])
        (a,) = self.acks('shadow_merge')
        self.assertEqual((a['decisionId'], a['would']), (self.DID, 'merge'))
        self.assertEqual(self.acks('decision_ack') + self.acks('merge'), [])
        self.assertEqual(s.load_state()['directMerge']['recent'][0]['outcome'], 'would_merge')

    def test_on_clean_merge_resolves_without_ceo(self):
        self.assertEqual(self.go('on'), {self.KEY})
        self.assertEqual(len(self.merged_calls()), 1)
        self.assertEqual([(a['outcome'], a['decisionId']) for a in self.acks('decision_ack')],
                         [('claimed', self.DID), ('acted', self.DID)])
        (m,) = self.acks('merge')
        self.assertEqual(m['approvalId'], self.DID)
        # nueva pasada: la decisión ya está cerrada, no se vuelve a mergear ni a registrar
        self.assertEqual(self.go('on'), set())
        self.assertEqual((len(self.merged_calls()), len(self.acks('merge'))), (1, 1))
        self.assertEqual([c for c in self.calls if c[0] != 'GET'], [])  # sin Decisiones ni comentarios nuevos

    def test_on_head_changed_falls_back_to_ceo(self):
        self.pr['headRefOid'] = 'c' * 40
        self.assertEqual(self.go('on'), set())
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual(self.acks('decision_ack') + self.acks('merge'), [])
        self.assertIn('head', s.load_state()['directMerge']['recent'][0]['reason'])

    def test_on_ci_not_green_or_conflict_falls_back(self):
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'FAILURE'}]
        self.assertEqual(self.go('on'), set())
        self.pr['statusCheckRollup'] = [{'name': 'ci', 'status': 'COMPLETED', 'conclusion': 'SUCCESS'}]
        self.pr['mergeable'] = 'CONFLICTING'
        self.assertEqual(self.go('on'), set())
        self.assertEqual(self.merged_calls(), [])

    def test_on_merge_command_rejects_falls_back_and_releases_claim(self):
        self.hold = True  # el propietario eligió hold para ese head: cmd_merge sale con 4
        self.assertEqual(self.go('on'), set())
        self.assertEqual(self.merged_calls(), [])
        final, claimed, _m = s.decision_ack_state(s.read_acks())
        self.assertEqual((final, claimed), (set(), set()))  # el CEO podrá reclamarla

    def test_already_merged_reconciles_without_second_merge(self):
        self.pr['state'] = 'MERGED'
        self.assertEqual(self.go('on'), {self.KEY})
        self.assertEqual(self.merged_calls(), [])
        (m,) = self.acks('merge')
        self.assertTrue(m['reconciled'])
        self.assertEqual([a['outcome'] for a in self.acks('decision_ack')], ['acted'])
        self.go('on')  # reintento tras caída: no duplica
        self.assertEqual((len(self.acks('merge')), len(self.acks('decision_ack')), self.merged_calls()), (1, 1, []))

    def test_crash_after_claim_is_reconciled_not_remerged(self):
        s._decision_ack(self.cfg, self.DID, 'claimed', 'detector')  # murió tras reclamar y tras mergear
        s.append_ack(dict(type='merge', at=s.time.time(), issueId='iid', head='b' * 40, approvalId=self.DID))
        self.pr['state'] = 'MERGED'
        self.assertEqual(self.go('on'), {self.KEY})
        self.assertEqual((self.merged_calls(), len(self.acks('merge'))), ([], 1))
        self.assertEqual(s.decision_ack_state(s.read_acks())[0], {self.DID})

    def test_claim_by_ceo_run_is_respected(self):
        s._decision_ack(self.cfg, self.DID, 'claimed', 'run del CEO')
        self.assertEqual(self.go('on'), set())
        self.assertEqual(self.merged_calls(), [])

    def test_merge_tasks_goes_to_ceo(self):
        self.dec_rows[0][2] = 'merge_tasks'
        self.approval[1] = 'merge_tasks'
        self.assertEqual(self.go('on'), set())
        self.assertEqual(self.merged_calls(), [])

    def pass_(self, mode):
        import os
        sid = {'unblock': '77777777-7777-7777-7777-777777777771', 'merge': '77777777-7777-7777-7777-777777777772'}
        self.cfg.update(directMerge=mode, standingIssues={r: dict(id=i, identifier='NSS-9') for r, i in sid.items()})
        self.json.dump(self.cfg, open(os.environ['CEO_SUPERVISOR_CONFIG'], 'w'))
        stand = {r: dict(route=r, id=i, identifier='NSS-9', status='done', live=False, assignedToCeo=True, hidden=False,
                         lastWake=None, lastRunAt=None, parkedWakeAt=None, runs=[]) for r, i in sid.items()}
        sn = dict(issues={}, busy=set(), blockers={}, interactions=[], longRuns=[], mergeEpoch={}, standing=stand, configRevs=0,
                  qaWatch={}, ceoEnvKeys=[], lastRuns={}, decided=[(self.DID, 'NSS-10', 100, 'ceo.merge_approval', 'iid')])
        fired = []
        orig = (s.snapshot, s.fire_route, s.cancel_closed_task_decisions)
        s.snapshot = lambda cfg, w=(): sn
        s.cancel_closed_task_decisions = lambda cfg: None
        s.fire_route = lambda cfg, route, standing, pend, total=None: (fired.append((route, [k for k, _ in pend])) or (True, 200))
        try:
            s.run_pass()
        finally:
            s.snapshot, s.fire_route, s.cancel_closed_task_decisions = orig
        return fired

    def test_run_pass_on_does_not_wake_ceo(self):
        self.assertEqual(self.pass_('on'), [])
        self.assertEqual(len(self.merged_calls()), 1)

    def test_run_pass_shadow_still_wakes_ceo(self):
        self.assertEqual(self.pass_('shadow'), [('merge', [self.KEY])])
        self.assertEqual(self.merged_calls(), [])
        self.assertEqual(len(self.acks('shadow_merge')), 1)

    def test_run_pass_on_fallback_wakes_ceo(self):
        self.pr['headRefOid'] = 'c' * 40
        self.assertEqual(self.pass_('on'), [('merge', [self.KEY])])

    def test_shadow_then_on_reevaluates_once(self):
        self.go('shadow')
        e = dict(self.entry, directMerge=s.load_state()['directMerge'] and dict(mode='shadow', outcome='would_merge'))
        self.assertFalse(s.direct_merge_candidate(e, 'shadow'))
        self.assertTrue(s.direct_merge_candidate(e, 'on'))

    def test_default_mode_is_shadow(self):
        self.assertEqual((s.direct_merge_mode({}), s.direct_merge_mode(dict(directMerge='on')),
                          s.direct_merge_mode(dict(directMerge='bogus'))), ('shadow', 'on', 'off'))


ENG = '44444444-4444-4444-4444-444444444444'


if __name__ == '__main__':
    unittest.main()
