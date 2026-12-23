# Persistent Mode (∞) для OpenCode Desktop

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English version](README.en.md)

Плагин для OpenCode Desktop, который добавляет автономный режим работы к цели: агент сам продолжает шаги после окончания хода, ведёт цель, план и прогресс, умеет уходить в Resting без расхода токенов и останавливается по готовности или лимитам.

Репозиторий: [github.com/Kyotia/opencode-persistent-mode](https://github.com/Kyotia/opencode-persistent-mode) · Автор: [drize (Kyotia)](https://github.com/Kyotia)

## Возможности

- Кнопка **∞ Persistent** в панели ввода:
  - **левый клик** — простой переключатель: выключен → включить для этого чата (кнопка становится фиолетовой), включён → сразу выключить, без карточек и подтверждений;
  - **правый клик** — панель «Лимиты и остановка»: проценты OpenCode Go (5-часовое окно, неделя, месяц), время сброса и пороги остановки.
- В правой панели есть переключатель **«Автоподтверждение доступа к другим папкам»**: когда ∞ активен, запросы OpenCode на доступ к папкам вне проекта (`external_directory`) подтверждаются автоматически для этой сессии и её субагентов, чтобы цикл не простаивал на ожидании разрешения. Явные запреты (`deny`) и остальные разрешения (edit/bash/read и т.п.) не меняются. По умолчанию выключено.
- **Автоопределение лимитов других провайдеров:** плагин читает заголовки HTTP-ответов моделей (`x-ratelimit-*`, `anthropic-ratelimit-*`, unified 5h/7d) и автоматически показывает процентные шкалы «использовано / осталось» для провайдера. Каталог названий охватывает 61 провайдера и план (OpenAI, Anthropic, Google, OpenRouter, DeepSeek, xAI, Mistral, Groq, GitHub Copilot и др.); провайдер появляется в панели после первого ответа, который вернул такие заголовки.
- Режим действует только в том чате, где включён. Если включить его во время уже идущего ответа, цель берётся из текущего запроса, а в идущий ход подставляется steer-инструкция Persistent mode.
- Выключение во время ответа не обрывает текущий ход: он дописывается как обычный, а автопродолжений больше не будет. Для остановки самого ответа есть штатная кнопка «стоп» в поле ввода.
- Агент получает системный промпт `## Persistent mode (active)` (цель, критерии, план, прогресс, бюджет) и инструмент `persistent` (`plan`, `progress`, `rest`, `wait`, `done`, `continue`). После `done` состояние становится `completed` и цикл останавливается.
- Лимиты проверяются на сервере перед каждым шагом и каждые 30 секунд, поэтому остановка работает, даже если окно приложения закрыто.

## Совместимость

- Проверено на **OpenCode Desktop 2.6.7**, контракт плагина **1.22**, GUI API `gui-experimental` + capability `server-rpc`.
- Плагин использует экспериментальные API плагинов OpenCode, которые могут меняться между версиями. Обновляйте `@opencode/plugin` и `contract` вместе с OpenCode.
- Телеметрии нет. Проценты OpenCode Go и бюджеты Console запрашиваются только у официальных эндпоинтов OpenCode с credential активной интеграции OpenCode; токены не сохраняются плагином.

## Установка

### Одной командой (рекомендуется)

Установите плагин штатной командой OpenCode CLI (входит в OpenCode Desktop):

```bash
opencode plugin add github:Kyotia/opencode-persistent-mode
```

Можно закрепить ветку или коммит: `github:Kyotia/opencode-persistent-mode#main`. Команда сама скачает пакет, положит его в кэш OpenCode и добавит в глобальный `opencode.json` — вручную копировать папки не нужно.

После установки перезапустите OpenCode Desktop (или выполните `opencode reload`). При первом запуске приложение один раз спросит подтверждение доверия для стороннего плагина — нажмите **«Включить»**. Это стандартная проверка безопасности OpenCode, она не требует ручной установки файлов.

Полезные команды:

```bash
opencode plugin list                 # проверить, что плагин установлен
opencode plugin update               # обновить плагин из репозитория
opencode plugin remove github:Kyotia/opencode-persistent-mode
```

### Ручная установка (запасной вариант / разработка)

1. Скопируйте папку плагина в `~/.config/opencode/plugins/persistent-mode` (Windows: `%USERPROFILE%\.config\opencode\plugins\persistent-mode`).
2. В OpenCode Desktop откройте **Настройки → Плагины**, включите **Persistent Mode** и подтвердите **«Включить»** в запросе доверия.
3. После изменения файлов плагина доверие запрашивается заново, так как оно привязано к SHA-256 файлов.

Для разработки нужен Node.js 22+:

```bash
npm ci
npm run check
```

## Использование

- Нажмите **∞ Persistent** (кнопка станет фиолетовой) и отправьте сообщение с целью. Если агент уже работает, текущий запрос сразу станет целью.
- Если нужно выключить режим — нажмите **∞ Persistent** ещё раз. Кнопка станет обычной, цель и автопродолжение будут убраны.
- Правый клик по кнопке открывает «Лимиты и остановка»:
  - процентные шкалы OpenCode Go с временем сброса;
  - автоматически найденные бюджеты OpenCode Console (если они есть у workspace) — такими же процентными шкалами, без выбора провайдера;
  - переключатель **«Автоподтверждение доступа к другим папкам»** — автоматически разрешает запросы `external_directory` во время активного ∞ (для этой сессии и субагентов); настройка общая для всех чатов и сохраняется между перезапусками;
  - блок **«Провайдеры · автоопределение»** — шкалы использованных процентов и «осталось N% · сброс через …» по заголовкам ответов использованных провайдеров;
  - пресеты порогов `70% / 80% / 85% / 90% / Выкл` и ручной ввод трёх порогов (5ч, неделя, месяц).

## Автоопределение лимитов провайдеров

Плагин автоматически разбирает заголовки ответов моделей и добавляет провайдера в блок «Провайдеры · автоопределение»:

- **OpenAI-совместимые:** `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`, `x-ratelimit-reset-requests`, а также `*-tokens` пары (OpenAI, Groq, Cerebras, Together AI, Fireworks AI, DeepSeek, xAI, Mistral, OpenRouter, SiliconFlow, Novita и другие OpenAI-совместимые API);
- **Anthropic:** unified-окна подписки `anthropic-ratelimit-unified-5h-utilization` / `...-7d-utilization` с `...-reset`, а при их отсутствии — `anthropic-ratelimit-requests-*` и `...-tokens-*`;
- **общие:** `x-ratelimit-limit`, `x-ratelimit-remaining`, `x-ratelimit-reset`.

Каталог дружественных названий содержит **61 провайдера и план**: OpenAI, Anthropic, Claude Agent, Gemini API key, Google AI Ultra plan, Vertex, GitHub Copilot, OpenRouter, DeepSeek, xAI, Mistral, Groq, Cerebras, Together AI, Fireworks AI, Perplexity, Poe, Requesty, SiliconFlow, Synthetic, Venice AI, Vercel AI Gateway, Z.AI, Zhipu AI, Moonshot AI, Kimi For Coding, Alibaba, MiniMax, Nebius, Novita AI, Nvidia, SambaNova, Baseten, Cloudflare, Cohere, Deep Infra, Friendli, Inception, Morph, Upstage, LiteLLM, DevPass (LLM Gateway) и другие.

Провайдер появляется в панели после первого ответа, содержащего такие заголовки; если API провайдера их не отдаёт, строка не показывается. Эти шкалы **информационные** (лимиты запросов/токенов/окон подписки, а не помесячная оплата); автоматическая остановка по порогам применяется к OpenCode Go и бюджетам Console, а также к локальному бюджету.

## Лимиты по умолчанию

| Лимит | По умолчанию | Где настраивается |
| --- | --- | --- |
| OpenCode Go, 5-часовое окно | 85% | правый клик или `maxRollingPercent` |
| OpenCode Go, неделя | 90% | правый клик или `maxWeeklyPercent` |
| OpenCode Go, месяц | 90% | правый клик или `maxMonthlyPercent` |
| Бюджеты OpenCode Console | 85% | `maxBudgetPercent` в options |
| Автопродолжения | 40 | `maxSteps` в options |
| Активные минуты | 240 | `maxMinutes` в options |
| Расход на цель | $10 | `maxCostUsd` в options |
| Ошибок подряд | 3 | `maxConsecutiveFailures` |
| Шагов без прогресса | 6 | `maxStalledSteps` |
| Автоподтверждение доступа к другим папкам | выкл | правый клик или `autoApproveExternal` |

`0` отключает соответствующий лимит. При достижении порога текущий ход прерывается, состояние становится `blocked` с причиной остановки. После сброса окна лимита поднимите порог (или отключите и снова включите ∞) и отправьте задачу заново.

## Настройки по умолчанию

Значения по умолчанию можно переопределить в `~/.config/opencode/opencode.json`:

```jsonc
{
  "plugins": [
    {
      "package": "<absolute-path-to-plugin>",
      "options": {
        "maxSteps": 40,
        "maxMinutes": 240,
        "maxCostUsd": 10,
        "maxConsecutiveFailures": 3,
        "maxStalledSteps": 6,
        "maxRollingPercent": 85,
        "maxWeeklyPercent": 90,
        "maxMonthlyPercent": 90,
        "maxBudgetPercent": 85,
        "autoApproveExternal": false
      }
    }
  ]
}
```

Пороги OpenCode Go, изменённые через правый клик, сохраняются в хранилище плагина и имеют приоритет над настройками по умолчанию. Переключатель автоподтверждения тоже сохраняется в хранилище плагина; `autoApproveExternal: true` в options включает его по умолчанию до первого переключения.

## Структура

```text
index.ts            серверная часть: хуки (включая http.response и permission.evaluate), инструмент persistent, RPC, Go/Console usage, монитор лимитов
rpc.ts              схема RPC между GUI и сервером
src/engine.ts       состояние цели, автопродолжение, Resting, проверка бюджетов, снимки лимитов провайдеров
src/provider-usage.ts каталог 61 провайдера и разбор заголовков rate-limit
src/prompt.ts       системный промпт и тексты синтетических сообщений
src/types.ts        типы и значения лимитов по умолчанию
gui/init.ts         кнопка ∞ Persistent и панель «Лимиты и остановка»
test/engine.test.ts тесты движка
test/provider-usage.test.ts тесты разбора rate-limit заголовков и каталога провайдеров
test/plugin.test.ts smoke-тесты регистрации плагина (хуки, RPC, контекст, steer/disable)
```

## Проверка

```bash
npm ci
npm run check
```

- `npm run typecheck` — проверка типов серверной и GUI частей.
- `npm test` — 65 тестов: переходы состояний, автопродолжение, Resting, включение во время активного хода, лимиты шагов/времени/стоимости, пороги OpenCode Go, бюджеты Console (общие и по моделям), автоподтверждение доступа к другим папкам (только для активного ∞ и с учётом субагентов), разбор rate-limit заголовков 60+ провайдеров и сохранение снимков, восстановление после перезапуска, ошибки и backoff, а также smoke-тесты подключения плагина.
- Вручную проверены: переключение ∞, steer-сообщение при включении на ходу, автопродолжение после окончания хода и остановка по порогу Go с переходом в `blocked` без автопродолжения.

## Лицензия

[MIT](LICENSE)
