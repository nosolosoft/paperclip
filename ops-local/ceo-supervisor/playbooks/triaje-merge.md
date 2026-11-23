# Playbook CEO: triaje de merge

Te ha despertado el detector con un comentario en tu tarea permanente «Supervisión CEO: triaje de merge». Cada señal es una tarea `in_review` en etapa `approval` con QA PASS y una o más PRs. Tu trabajo es dejar un veredicto sobre el head exacto. **Nunca apruebas la etapa ni mergeas**: mergea Manu. Responde en español.

`SUP` = `python3 /home/manu/proyectos/paperclip/ops-local/ceo-supervisor/supervisor.py`

## 1. Inicio

1. Ejecuta `SUP pending --route merge`.
2. Lee `mode`. Con `"observe"`: `PATCH` de tu tarea propia a `done` («modo observe») y termina.
3. Si el comando sale con código 3 (`detector parado`): comenta eso en tu tarea propia, ciérrala a `done` y termina.
   Código de salida 2 de `ack` sobre una señal en la que ya actuaste: es normal (el detector la cerró mientras actuabas). No reintentes ni escales por ello.
4. Cancela cada entrada de `staleDecisions`: `POST /api/decisions/<id>/cancel` con cuerpo `{}`. Si el servidor rechaza la cancelación, déjala (caduca a las 48 h) y sigue.
5. Trata las señales que devuelve `pending` (como máximo 2); las restantes (`remaining`) quedan sin `ack` y se vuelven a disparar (como máximo 3 avisos por señal; después pasa a «sin atender»).

Credencial: solo `Authorization: Bearer $PAPERCLIP_API_KEY` y `X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID` contra `$PAPERCLIP_API_URL`. Prohibido leer `~/.paperclip/auth.json`.

## 2. Procedimiento

Sigue `~/.omp/agent/commands/merge-pr.md`, **secciones 1, 2 y 3 enteras** (la sección 3 incluye sus siete comprobaciones numeradas: tarea, CI, QA Paperclip sobre este head, mergeabilidad real con `git merge-tree`, ancestría/dependencias, spec contra el diff, defectos reales), para las PRs de `detail.prUrls`. El fichero del comando no se edita. Sustituciones:

- **Credencial.** La del agente (la de la sección 1). Donde el comando dice «token de board», usa la tuya.
- **Repo y PR.** Los de la señal (`--repo owner/repo` y número de `detail.prUrls`). No enumeres todas las PRs abiertas, salvo para simular la cadena de merge (`merge-tree` por pares) entre las candidatas de la misma señal o del mismo repo.
- **Skills de proyecto**, por ruta. Léela y aplica sus checks adicionales:
  - PathTimes (repo `nosolosoft/pathtime`): `~/.omp/agent/managed-skills/pathtimes-review-open-prs-against-paperclip/SKILL.md`
  - OppTests (repos de OppTests): `~/.omp/agent/managed-skills/triage-opptests-open-prs-against-paperclip/SKILL.md`
  El lanzador solo te lista skills `paperclip*`; el resto se leen por ruta.
- **Caché.** No leas ni escribas `/tmp/merge-pr-*.md`. La caché de veredictos es `detail.previousVerdict`.
- **Sin `ask`.** Lo que el comando preguntaría al propietario va en la Decisión.
- **Secciones 4 (desbloqueo) y 5 (informe) del comando: no se aplican.** El desbloqueo lo cubre la ruta `unblock` y el informe es el comentario más la Decisión.
- **Temporales y worktrees** en `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`, no en `/tmp`. Bórralos al terminar; `git -C <checkout> status --short` de cada checkout debe quedar como estaba. Todo runtime o test, en un worktree temporal; nada de `pkill`/`killall`.
- **Revisores.** Un subagente `reviewer` por PR, y pase `adversarial` cuando lo exija la skill o el diff toque pagos, cuotas, concurrencia, auth o migraciones. Si la herramienta de subagentes no está disponible: si el diff tiene hasta 900 líneas, léelo entero tú y anota «sin revisor independiente»; si es mayor, veredicto `NO_REVISADA`.
- **Rama de integración.** Es la `defaultRef` del workspace del proyecto (en OppTests se integra en `develop`, no en `master`); nunca la asumas.

Una señal puede cubrir varias PRs: el veredicto vale solo si todas cumplen. El veredicto vale únicamente para el head citado.

## 3. Retriaje con el mismo head

Si `detail.previousVerdict.head` coincide con el head actual y solo cambió `mergeEpoch` (se mergeó algo en el proyecto): repite solo `git merge-tree` contra la base actual y la simulación de cadena.

- Si el veredicto no cambia: `SUP ack <key> --outcome noop --cause verdict_unchanged --verdict <el mismo> --head <sha>`, sin comentario ni Decisión nuevos.
- Si cambia: cancela la Decisión anterior (`POST /api/decisions/<previousVerdict.decisionId>/cancel` con `{}`) y sigue como veredicto nuevo (secciones 4–6).

## 4. Veredicto `LISTA`

Las siete comprobaciones de la sección 3 del comando superadas sobre el head exacto. En este orden:

1. Comentario en la tarea: `POST /api/issues/<id>/comments` con el cuerpo «Comentario de veredicto LISTA» de la sección 9.
2. Decisión `ceo.merge_ready` (plantilla de la sección 9), **después** del comentario.
3. `SUP ack <key> --outcome commented --cause merge_ready --verdict LISTA --head <sha> --decision-id <id>`

## 5. Veredicto `NO_LISTA`

Defecto confirmado con file:line, CI rojo, conflicto con la base o criterio incumplido. Causa del `ack`: `merge_defect`, `merge_conflict` o `merge_ci_red` (para criterio incumplido, `merge_defect`).

- **Modo `shadow`:**
  1. Comentario en la tarea (`POST /api/issues/<id>/comments`) con el veredicto y los defectos.
  2. Decisión `ceo.merge_not_ready` con `metadata.returned=false`.
  3. `SUP ack <key> --outcome commented --cause <merge_defect|merge_conflict|merge_ci_red> --verdict NO_LISTA --head <sha> --decision-id <id>`
- **Modo `act`:**
  1. Escribe el cuerpo en un fichero (en `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`). El cuerpo dice: defectos con file:line (o check fallido con nombre y URL, o ficheros en conflicto de merge-tree), «el QA PASS anterior deja de valer», misma rama y misma PR, `merge` de la base en la rama sin rebase y nuevo handoff.
  2. `SUP return <NSS-n> --head <sha> --body-file <ruta>`. No comentes aparte: el `PATCH` del comando ya lleva el comentario («**Triaje de merge (CEO): NO LISTA**» + tu cuerpo).
  3. Decisión `ceo.merge_not_ready` con `metadata.returned=true` y `body` con «devuelta al Engineer <nombre>».
  4. `SUP ack <key> --outcome acted --cause <merge_defect|merge_conflict|merge_ci_red> --verdict NO_LISTA --head <sha> --decision-id <id>`
  5. Si `return` falla con código 4 o 5 (nada escrito): comentario en la tarea con el veredicto, Decisión `ceo.owner_action` y `SUP ack <key> --outcome escalated --cause <la misma causa> --verdict NO_LISTA --head <sha> --decision-id <id> --recheck-min 4320 --note "<salida de return>"`.
  6. Si `return` sale con código 6 (escrito, verificación dudosa): **no comentes ni escales**; la tarea ya se devolvió. Sigue con los pasos 3 y 4 y anota el 6 en `--note` del `ack`.

## 6. Veredicto `NO_REVISADA`

Sin tiempo, sin revisor, sin repo local o git < 2.38. Decisión `ceo.owner_action` y:

`SUP ack <key> --outcome escalated --cause merge_not_reviewed --verdict NO_REVISADA --decision-id <id> --recheck-min 4320`

## 7. Reglas

- Nunca `PATCH status:"in_review"`, ni cambies la configuración, instrucciones o permisos de ningún agente.
- Nunca mergees, hagas push, comentes en GitHub ni despliegues. No entres en Netcup.
- Nunca apruebes la etapa de aprobación ni la cierres a `done`.
- El veredicto vale solo para el head citado.
- No toques una tarea con run vivo.
- Presupuesto por run: **16 unidades** de escritura en tareas ajenas (el servidor permite 20 y los rechazos también cuentan): `PATCH` con `comment` = 2, `PATCH` sin `comment` = 1, comentario = 1, respuesta de interacción = 1, `PUT` de documento = 1; los rechazos 403/409/422 también gastan; crear o cancelar una Decisión no gasta. Un `supervisor.py return` gasta 2. Al llegar a 16, o ante un 429: deja las señales restantes sin `ack` y cierra. No repitas una llamada rechazada: escala con una Decisión.
- Respuestas al crear una Decisión: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancela la anterior y crea con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anótalo en `--note` y sigue sin Decisión).

## 8. Cierre

1. `ack` de cada señal tratada.
2. Limpia `~/.cache/ceo-triage/<PAPERCLIP_RUN_ID>/`, referencias `refs/triage/pr<N>` y worktrees; comprueba `git status --short` de cada checkout.
3. `PATCH` de tu tarea propia a `done` con una tabla `PR | tarea | head | veredicto | evidencia`.

## 9. Plantillas

Comentario de veredicto `LISTA`:

```markdown
**Triaje de merge (CEO): LISTA**
- PR: <url> · head `<sha de 40>` · base `<rama>` @ `<sha>`
- CI: <verde, n/n> · QA Paperclip sobre este head: PASS
- merge-tree: limpio · cadena con <otras PRs>: <limpia | orden sugerido>
- Criterios: <n>/<n> comprobados contra el diff
- Revisión: <reviewer | adversarial | sin revisor independiente> · avisos no bloqueantes: <lista o «ninguno»>

`gh pr merge <N> -R <owner/repo> --merge --match-head-commit <sha de 40>`
```

Creación de Decisiones: `POST $PAPERCLIP_API_URL/api/companies/$PAPERCLIP_COMPANY_ID/decisions` con la credencial del agente. El esquema es estricto: ninguna clave fuera de estas.

`ceo.merge_ready` (caduca sola al mergear por el efecto `strict` de `hold`). Se crea **después** del comentario de veredicto: el efecto `strict` compara el `updatedAt` de la tarea con el de la creación.

```json
{"title": "Lista para mergear: NSS-947 · nosolosoft/pathtime#197",
 "body": "<el comentario de veredicto>",
 "ruleKey": "ceo.merge_ready",
 "idempotencyKey": "ceo.merge_ready:<issueId>:<heads>:<mergeEpoch>",
 "expiresAt": "<ahora + 48 h, ISO>",
 "continuationPolicy": "none",
 "metadata": {"issueId": "<uuid>", "identifier": "NSS-947", "heads": "<heads unidos por coma>", "signalKey": "<key>"},
 "options": [
  {"id": "ok", "label": "Enterado, la mergeo", "style": "primary", "effects": []},
  {"id": "hold", "label": "No mergear todavía", "style": "default",
   "effects": [{"type": "comment_on_issue", "targetIssueId": "<uuid de la tarea>", "staleness": "strict",
     "bodyMarkdown": "Propietario: no mergear todavía (respuesta al veredicto LISTA del CEO sobre `<sha>`)."}]}]}
```

`ceo.merge_not_ready`:

```json
{"title": "No lista: NSS-948 · nosolosoft/pathtime#196 — <motivo en 8 palabras>",
 "body": "<defectos con file:line; si returned=true: «devuelta al Engineer <nombre>»>",
 "ruleKey": "ceo.merge_not_ready",
 "idempotencyKey": "ceo.merge_not_ready:<issueId>:<heads>",
 "expiresAt": "<ahora + 48 h>", "continuationPolicy": "none",
 "metadata": {"issueId": "…", "identifier": "…", "heads": "…", "signalKey": "…", "returned": true},
 "options": [
  {"id": "ok", "label": "Enterado", "style": "primary", "effects": []},
  {"id": "disagree", "label": "No estoy de acuerdo", "style": "default", "effects": []}]}
```

`ceo.owner_action`:

```json
{"title": "Necesita tu acción: NSS-960 — <qué, en 8 palabras>",
 "body": "<qué pasa, evidencia, opciones exactas con la recomendada marcada, comando o enlace>",
 "ruleKey": "ceo.owner_action",
 "idempotencyKey": "ceo.owner_action:<signal key>",
 "expiresAt": "<ahora + 72 h>", "continuationPolicy": "none",
 "metadata": {"issueId": "…", "identifier": "…", "signalKey": "…"},
 "options": [
  {"id": "done", "label": "Hecho", "style": "primary", "effects": []},
  {"id": "skip", "label": "Ahora no", "style": "default", "effects": []}]}
```

Respuestas: 201 creada; 409 por reutilizar `idempotencyKey` con otro contenido (cancelar la anterior y crear con la clave más el sufijo `:r2`); 429 al superar 50 abiertas (anotar en `--note` y seguir sin Decisión).
