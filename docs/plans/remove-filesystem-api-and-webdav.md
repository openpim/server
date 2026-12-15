# План удаления файловых запросов GraphQL и WebDAV

Основание: [ADR-0001](../adr/0001-remove-filesystem-api-and-webdav.md). Все изменения выпускаем вместе, без периода устаревания, заглушек и проверки совместимости клиентов.

## 1. Удалить GraphQL-контракт и реализацию

- [ ] В `schema/index.graphql` удалить поля `Query.ls`, `Query.lsDirs`, `Query.lsFiles`, `Query.stat`, `Query.readFile`, `Query.isWebDAVEnabled` и `Mutation.setWebDAVEnabled`, а также типы `StatEntry` и `FileEntry`.
- [ ] В `src/resolvers/index.ts` удалить соответствующие резолверы, импорт состояния WebDAV из `../index`, функции `getAbsTarget`, `listFiles`, `statFile` и ставшие ненужными импорты файловых модулей.

## 2. Удалить WebDAV из HTTP-сервера

- [ ] В `src/index.ts` удалить регистрацию `/webdav` со всей обработкой запросов, создание сервера, подключение `PhysicalFileSystem`, локальную переменную `fsRoot` и настройку аутентификации WebDAV.
- [ ] Удалить экспортируемый флаг `isWebDAVEnabled`, функцию `setWebDAVEnabled` и ненужные импорты WebDAV и `fs`. Сохранить `userResolver`: он нужен для `/server.log`.
- [ ] В `src/structuredLogger.ts` убрать только альтернативу `webdav` из регулярного выражения маршрутов.
- [ ] Удалить зависимость командой `npm uninstall webdav-server`, обновив `package.json` и `package-lock.json`.

## 3. Описать несовместимое изменение в примечаниях к выпуску

- [ ] Перечислить семь удалённых полей GraphQL и маршрут `/webdav`. Указать, что включить их обратно настройкой нельзя и универсального API на замену не будет.

## Границы изменений

Сохраняем `FILES_ROOT`, данные на диске, внутренние операции хранилища и штатную работу с медиафайлами, импортом, экспортом и шаблонами. Не меняем `/server.log`, `/execution_log/:id` и `Mutation.query`.
