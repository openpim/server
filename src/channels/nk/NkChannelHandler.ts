import { randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'util'
import fetch from 'node-fetch'
import { Op } from 'sequelize'
import { ChannelHandler } from '../ChannelHandler'
import type { ChannelAttribute, ChannelCategory } from '../ChannelHandler'
import { ItemRelation } from '../../models/itemRelations'
import { Channel } from '../../models/channels'
import { Item } from '../../models/items'
import { ModelsManager } from '../../models/manager'
import { sequelize } from '../../models'

export class NkError extends Error {
    constructor(message: string, readonly httpStatus = 0, readonly retryAfter = 0, readonly ambiguous = false) {
        super(message)
        this.name = 'NkError'
    }
}

const NK_SANDBOX_API_BASE = 'https://api.nk.sandbox.crptech.ru/v3/'

const headers = ['good_name', 'brand', 'tnved']
const statuses = ['Rejected', 'Received', 'Moderated', 'Signed', 'Processing']

interface Prepared {
    entry: Record<string, any>
    gtin: string
    goodId?: string
    gtinAttr: string
    goodIdAttr: string
}
interface State {
    is_deleted?: boolean | string
    status: number
    message?: string
    nk?: Prepared & { token: string; index: number; feedId?: string }
    syncedAt?: number
}
interface RunContext {
    tenantId: string
    identifier: string
    gtinAttr: string
    goodIdAttr: string
    idAttr: { type: number }
    redact: (text: string) => string
}

interface Row {item: Item; state: State}
type ExportMode = { kind: 'send'; apiKey: string } | { kind: 'preview'; logBatch: (entries: any[]) => void }
const emulationExpressionError = 'Эмуляция НК не выполняет JavaScript-выражения маппинга'

export class NkChannelHandler extends ChannelHandler {
    public async processChannel(channel: Channel, language: string, data: any): Promise<void> {
        if (!channel.active) return
        const sync = data?.sync === true
        const emulate = process.env.OPENPIM_NK_EMULATION === 'true'
        if (sync && emulate) return
        const execution = await this.createExecution(channel)
        const {tenantId, identifier, config} = channel
        const {gtinAttr, goodIdAttr, apiKey} = config
        const key = typeof apiKey === 'string' ? apiKey.trim() : ''
        const redact = (text:string, secret = key) => secret ? text.split(secret).join('*****') : text
        try {
            if (!gtinAttr || !goodIdAttr || gtinAttr === goodIdAttr) throw new Error('Укажите разные атрибуты GTIN и good_id')
            const manager = ModelsManager.getInstance().getModelManager(tenantId)
            const idAttr = manager.getAttributeByIdentifier(goodIdAttr,true)?.attr
            const codeAttr = manager.getAttributeByIdentifier(gtinAttr,true)?.attr
            if (!idAttr || ![1,3].includes(idAttr.type) || idAttr.languageDependent || codeAttr?.type !== 1 || codeAttr.languageDependent) {
                throw new Error('GTIN должен быть строкой, good_id — строкой или целым числом, оба без локализации')
            }
            const requestKey = emulate ? undefined : this.requireApiKey(apiKey)
            const items = await Item.findAll({where:{tenantId, channels:sync ? {[identifier]:{status:4}} : NkChannelHandler.queueFilter(identifier)}, order:[['id','ASC']]})
            const runRows: Row[] = []
            const seen = new Set<string>()
            for (const item of items) {
                const state: State = item.channels[identifier]
                if (String(state.is_deleted) === 'true') continue
                if (sync ? state.status === 4 && !!state.nk?.feedId : state.status === 1) {
                    runRows.push({item, state})
                } else if (!sync && state.status === 4 && state.nk) {
                    seen.add(state.nk.gtin)
                }
            }
            const requests: string[] = []
            const run = { tenantId, identifier, gtinAttr, goodIdAttr, idAttr, redact }
            if (sync) await this.syncJob(runRows, run, requestKey!)
            const mode: ExportMode = emulate ? {kind: 'preview', logBatch: entries => {
                const body = redact(this.serializeFeed(entries), JSON.stringify(key).slice(1,-1))
                requests.push(`POST ${this.nkApiUrl('feed')}?apikey=*****&format=json\n${body}`)
            }} : {kind: 'send', apiKey: requestKey!}
            const preview = sync ? undefined : await this.exportQueue(runRows, run, channel, language, seen, mode)
            if (preview) {
                if (preview.errors) {
                    requests.unshift(`Эмуляция НК: фид не отправлен. Подготовлено: ${preview.prepared}, ошибок: ${preview.errors}\nПервая ошибка: ${preview.firstError}`)
                }
                await this.finishExecution(channel,execution,preview.errors ? 3 : 2,
                    requests.join('\n\n') || 'Эмуляция НК: нет запросов для вывода')
                return
            }
            const count = (status:number) => runRows.filter(row=>row.state.status === status).length
            await this.finishExecution(channel,execution,count(3) ? 3 : 2,`${sync ? 'Проверка статусов НК. ' : ''}Сохранено: ${count(2)}, ошибок: ${count(3)}, в обработке: ${count(4)}`)
        } catch (err) {
            const message = this.explainError(err, redact)
            await this.finishExecution(channel,execution,3,emulate ? `Эмуляция НК: фид не отправлен. ${message}` : message)
        }
    }

    static queueFilter(identifier: string) {
        return { [identifier]: { status: { [Op.in]: [1, 4] } } }
    }

    private retrySeconds(value: string | null): number {
        if (!value) return 0
        if (/^\d+$/.test(value)) return Number.isSafeInteger(Number(value)) ? Number(value) : 0
        const date = Date.parse(value)
        return Number.isFinite(date) ? Math.max(0, Math.ceil((date - Date.now()) / 1000)) : 0
    }

    private isId(value: unknown): boolean {
        return typeof value === 'number' ? Number.isSafeInteger(value) && value > 0 :
            typeof value === 'string' && /^[1-9]\d*$/.test(value)
    }

    private isObject(value: unknown): boolean {
        return value !== null && typeof value === 'object' && !Array.isArray(value)
    }

    private nkApiUrl(path: string): URL {
        const configured = process.env.NK_API_BASE?.trim() || NK_SANDBOX_API_BASE
        let base: URL
        try {
            base = new URL(configured)
        } catch {
            throw new NkError('NK_API_BASE: укажите полный HTTPS-адрес API НК')
        }
        if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
            throw new NkError('NK_API_BASE: нужен HTTPS-адрес без учётных данных, параметров или фрагмента')
        }
        if (!base.pathname.endsWith('/')) base.pathname += '/'
        return new URL(path, base)
    }

    private serializeFeed(entries: any[]): string {
        return JSON.stringify(entries.length === 1 ? entries[0] : entries)
    }

    private categoryTree(rows: any[]): ChannelCategory {
        const root: ChannelCategory = { id: '', name: 'root', children: [] }
        const nodes = new Map<number, ChannelCategory>()
        for (const row of rows) {
            const id = Number(row.cat_id)
            if (!Number.isSafeInteger(id) || id <= 0 || nodes.has(id)) throw new Error('Некорректная категория НК')
            nodes.set(id, { id: `cat_${id}`, name: row.cat_name })
        }
        for (const row of rows) {
            const parent = nodes.get(Number(row.cat_parent_id)) || root
            if (!parent.children) parent.children = []
            parent.children.push(nodes.get(Number(row.cat_id))!)
        }
        // Every node has one parent. A cycle leaves an unreachable component.
        const queue = [root]
        for (const node of queue) if (node.children) queue.push(...node.children)
        if (queue.length !== nodes.size + 1) throw new Error('Цикл в дереве категорий НК')
        return root
    }

    private validId(id: unknown): boolean {
        return this.isId(id) && Number.isSafeInteger(Number(id))
    }

    private tradeGtin(product: any): string | undefined {
        if (!Array.isArray(product?.identified_by)) return undefined
        const units = product.identified_by.filter((u: any) => u?.type === 'gtin' && u.level === 'trade-unit')
        if (units.length !== 1 || (units[0].multiplier ?? 1) !== 1) return undefined
        return units[0].value
    }

    private scalar(value: any): string {
        if (value == null) return ''
        if (typeof value !== 'string' && typeof value !== 'boolean' && !Number.isFinite(value)) throw new Error('Ожидалось простое значение атрибута НК')
        return String(value).trim() ? String(value) : ''
    }

    private applies(row: any, gtin: string): boolean {
        return (!row?.level || row.level === 'trade-unit') && (!row?.gtin || row.gtin === gtin)
    }

    private sameValue(row: any, attr: any): boolean {
        return String(row?.attr_id) === String(attr.attr_id) && row.attr_value === attr.attr_value &&
            (row.attr_value_type || '') === (attr.attr_value_type || '')
    }

    private buildEntry(
        { gtin, goodId, catId, fields, existing }: {
            gtin: string; goodId?: string; catId: number; fields: Record<string, any>; existing?: any
        },
        preview = false
    ): any {
        if (gtin == null || gtin === '') throw new Error('Не заполнен GTIN')
        if (typeof gtin !== 'string' || !/^\d{8,14}$/.test(gtin)) throw new Error('Некорректный GTIN')
        if (!Number.isSafeInteger(catId) || catId <= 0) throw new Error('Некорректная категория НК')
        const entry: any = {
            gtin, identified_by: [{ type: 'gtin', level: 'trade-unit', multiplier: 1, value: gtin }],
            moderation: 0, categories: [{ cat_id: catId }], good_attrs: []
        }
        if (goodId != null && goodId !== '') {
            if (!this.validId(goodId) || (!preview && (!this.validId(existing?.good_id) || String(existing.good_id) !== goodId || this.tradeGtin(existing) !== gtin))) {
                throw new Error('Не подтверждено соответствие good_id и GTIN в НК')
            }
            if (!preview && existing.good_status !== 'draft') throw new Error('Обновлять можно только черновик НК')
            entry.good_id = Number(goodId)
        } else if (existing != null) {
            throw new Error('Карточка с таким GTIN уже существует. Укажите good_id вручную')
        }

        for (const [key, raw] of Object.entries(fields)) {
            if (key.startsWith('#') && headers.includes(key.slice(1))) {
                const value = this.scalar(raw).trim()
                if (value) entry[key.slice(1)] = value
                continue
            }
            if (!this.validId(key)) throw new Error('Некорректный идентификатор атрибута НК')
            for (const item of Array.isArray(raw) ? raw : [raw]) {
                const spec = item && typeof item === 'object' ? item : { value: item }
                if (!('value' in spec) || (spec.delete !== undefined && typeof spec.delete !== 'boolean')) throw new Error(`Некорректное значение атрибута ${key}`)
                const attr: any = { attr_id: Number(key), attr_value: this.scalar(spec.value) }
                if (spec.type != null) attr.attr_value_type = this.scalar(spec.type)
                if (spec.delete) {
                    if (!entry.good_id || !attr.attr_value || (!preview && (!Array.isArray(existing.good_attrs) ||
                        !existing.good_attrs.some((row: any) => this.applies(row, gtin) && this.sameValue(row, attr))))) {
                        throw new Error(`Не подтверждено удаляемое значение атрибута ${key}`)
                    }
                    attr.delete = 1
                }
                if (attr.attr_value) entry.good_attrs.push(attr)
            }
        }
        if (entry.tnved && !/^\d{4}(?:\d{6})?$/.test(entry.tnved)) throw new Error('ТН ВЭД должен содержать 4 или 10 цифр')
        if (!entry.good_id) {
            for (const key of headers) if (!entry[key]) throw new Error(`Не заполнено поле #${key}`)
        } else if (!entry.good_attrs.length && !headers.some(key => entry[key])) {
            throw new Error('Нет значений для обновления черновика НК')
        }
        return entry
    }

    private matchesEntry(entry: any, product: any): boolean {
        if (product?.good_status !== 'draft') return false
        if (!this.validId(product?.good_id) || !entry?.gtin || entry.gtin !== this.tradeGtin(product) || entry.gtin !== this.tradeGtin(entry)) return false
        if (entry.good_id != null && String(entry.good_id) !== String(product.good_id)) return false
        if (!Array.isArray(entry.categories) || !entry.categories.length || !Array.isArray(product.categories)) return false
        for (const category of entry.categories) {
            if (!this.validId(category?.cat_id) || !product.categories.some((c: any) => String(c?.cat_id) === String(category.cat_id))) return false
        }
        if (entry.good_name != null && entry.good_name !== product.good_name) return false
        if (entry.brand != null && entry.brand !== product.brand_name) return false
        const rows = Array.isArray(product.good_attrs) ? product.good_attrs.filter((row: any) => this.applies(row, entry.gtin)) : null
        if (!Array.isArray(entry.good_attrs)) return false
        if ((entry.tnved || entry.good_attrs.length) && !Array.isArray(rows)) return false
        if (entry.tnved && !rows.some((row: any) => ['3959', '13933'].includes(String(row?.attr_id)) && row.attr_value === entry.tnved)) return false
        for (const attr of entry.good_attrs) {
            if (!this.validId(attr?.attr_id) || !attr.attr_value) return false
            if (attr.delete === 1) {
                // Missing or incomplete data cannot prove absence of the deleted value.
                if (rows.some((row: any) => !this.validId(row?.attr_id) || (String(row.attr_id) === String(attr.attr_id) &&
                    (typeof row.attr_value !== 'string' || row.attr_value === attr.attr_value && (!row.attr_value_type || this.sameValue(row, attr)))))) return false
            } else if (!rows.some((row: any) => String(row?.attr_id) === String(attr.attr_id) && row.attr_value === attr.attr_value &&
                (!attr.attr_value_type || this.sameValue(row, attr)))) return false
        }
        return !!(entry.good_attrs.length || headers.some(key => entry[key]))
    }

    private describe(error: any): string {
        if (typeof error === 'string') return error
        const text = error?.text || error?.message || error?.status_message
        const attr = error?.attr_id ?? error?.attribute_id
        return (attr ? `Атрибут ${attr}: ` : '') + (typeof text === 'string' ? text : 'Ошибка обработки в НК')
    }

    private evaluateFeed(result: any, index: number, gtin: string): { state: 'pending' | 'error' | 'verify'; message: string } {
        const pending = { state: 'pending' as const, message: 'Ожидается подтверждение НК' }
        if (!result || !Number.isSafeInteger(index) || index < 0 || !gtin) return pending
        const messages = new Set<string>()
        let uncertain = false
        const add = (errors: any) => {
            for (const error of Array.isArray(errors) ? errors : [errors]) messages.add(this.describe(error) || 'Ошибка обработки в НК')
        }
        const details = result.error_details
        if (result.errors || (details != null && (typeof details !== 'object' || Array.isArray(details) ||
            Object.keys(details).some(key => !['items', 'commonError'].includes(key))))) uncertain = true
        if (details?.commonError) add(details.commonError)
        if (result.error) add(result.error)
        for (const items of [details?.items, result.item]) {
            if (items == null) continue
            if (!Array.isArray(items)) {
                uncertain = true
                continue
            }
            for (const item of items) {
                if (item?.id != null && !/^(0|[1-9]\d*)$/.test(String(item.id))) uncertain = true
                const byIndex = item?.id != null && String(item.id) === String(index)
                const byGtin = item?.gtin === gtin
                if (byIndex || byGtin) {
                    if (item.id != null && !byIndex || item.gtin && !byGtin) uncertain = true
                    else add(item.errors ?? item)
                } else if (item?.id == null && !item?.gtin) uncertain = true
            }
        }
        // The compact format uses zero-based entry numbers, not array positions in the error list.
        if (result.result != null) {
            if (typeof result.result !== 'object' || Array.isArray(result.result)) uncertain = true
            let count = 0
            for (const [key, errors] of Object.entries(result.result)) {
                if (key === 'totalErrors') continue
                if (!/^\d+$/.test(key) || !Array.isArray(errors)) uncertain = true
                else {
                    count += errors.length
                    if (key === String(index)) add(errors)
                }
            }
            if (result.result.totalErrors != null && Number(result.result.totalErrors) !== count) uncertain = true
        }
        if (messages.size) return { state: 'error', message: Array.from(messages).join('; ') }
        if (result.status === 'Rejected' || result.status_id === 0) return { state: 'error', message: 'НК отклонил пакет обновлений' }
        if (uncertain || (result.status_id != null && statuses[result.status_id] !== result.status)) return pending
        if (!['Received', 'Moderated', 'Signed'].includes(result.status)) return pending
        return { state: 'verify', message: 'Требуется сверка карточки НК' }
    }

    private categoryId(value: string) {
        const match = /^(?:cat_)?([1-9]\d*)$/.exec(value)
        if (!match) throw new Error('Не выбрана категория НК')
        return Number(match[1])
    }

    private requireApiKey(apiKey: unknown): string {
        if (typeof apiKey !== 'string' || !apiKey.trim()) throw new NkError('Не указан ключ API НК')
        return apiKey.trim()
    }

    private async fetchAttributes(apiKey: string, catId: number): Promise<any[]> {
        if (!this.isId(catId)) throw new NkError('Некорректный идентификатор категории НК')
        return this.list(apiKey, 'attributes', { cat_id: String(catId), attr_type: 'a' })
    }

    private async fetchProducts(apiKey: string, by: 'gtins' | 'good_ids', ids: string[]): Promise<any[]> {
        if ((by !== 'gtins' && by !== 'good_ids') || !Array.isArray(ids) || !ids.length || ids.length > 25 ||
            ids.some(id => typeof id !== 'string' || !/^\d+$/.test(id))) {
            throw new NkError('Укажите от 1 до 25 идентификаторов товаров НК')
        }
        const rows = await this.list(apiKey, 'feed-product', { [by]: ids.join(';') })
        if (rows.some(row => !this.isId(row.good_id))) throw new NkError('В ответе НК нет корректного good_id', 200)
        return rows
    }

    private async submitFeed(apiKey: string, entries: any[]): Promise<string> {
        if (!Array.isArray(entries) || !entries.length || entries.length > 500 || !entries.every(this.isObject)) {
            throw new NkError('Фид НК должен содержать от 1 до 500 товаров')
        }
        let body: string
        try {
            body = this.serializeFeed(entries)
        } catch {
            throw new NkError('Не удалось сформировать JSON фида НК')
        }
        if (!body || Buffer.byteLength(body) > 25_000_000) throw new NkError('Недопустимый размер фида НК (до 25 МБ)')
        const result = await this.fetchNk(apiKey, 'feed', {}, body)
        if (!this.isId(result.feed_id)) throw new NkError('НК не вернул корректный feed_id', 200, 0, true)
        return String(result.feed_id)
    }

    private async fetchFeedStatus(apiKey: string, feedId: string): Promise<any> {
        if (!this.isId(feedId)) throw new NkError('Некорректный feed_id НК')
        const result = await this.fetchNk(apiKey, 'feed-status', { feed_id: feedId, verbose: 'true' })
        if (!this.isId(result.feed_id) || String(result.feed_id) !== feedId) {
            throw new NkError('Ответ НК не соответствует запрошенному фиду', 200)
        }
        return result
    }

    private async list(apiKey: string, path: string, params: Record<string, string>): Promise<any[]> {
        const rows = await this.fetchNk(apiKey, path, params)
        if (!Array.isArray(rows) || !rows.every(this.isObject)) throw new NkError('НК не вернул ожидаемый список', 200)
        return rows
    }

    private async fetchNk(apiKey: string, path: string, params: Record<string, string>, body?: string): Promise<any> {
        const url = this.nkApiUrl(path)
        url.search = new URLSearchParams({ apikey: apiKey, format: 'json', ...params }).toString()
        const post = body !== undefined
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 30000)
        try {
            const response = await fetch(url, {
                method: post ? 'POST' : 'GET', redirect: 'manual', signal: controller.signal,
                headers: post ? { 'Content-Type': 'application/json' } : undefined, body
            }).catch(() => {
                // Transport errors may contain the entire URL including the API key.
                throw new NkError('Не удалось получить ответ НК', 0, 0, post)
            })
            const status = response.status
            const delay = this.retrySeconds(response.headers.get('retry-after'))
            if (status !== 200) {
                const rejected = status >= 400 && status < 500 && status !== 408
                throw new NkError(`Ошибка запроса к НК: HTTP ${status}`, status, delay, post && !rejected)
            }
            const data = await response.json().catch(() => null)
            if (!this.isObject(data) || data.error || data.errors || data.success === false || data.result == null) {
                throw new NkError('Ошибка или некорректный ответ НК', status, delay, post)
            }
            return data.result
        } finally {
            clearTimeout(timeout)
        }
    }

    public async getCategories(channel: Channel): Promise<{ list: ChannelCategory[] | null, tree: ChannelCategory | null }> {
        return { list:null, tree:this.categoryTree(await this.list(this.requireApiKey(channel.config.apiKey), 'categories', {})) }
    }

    public async getAttributes(channel: Channel, category: string): Promise<ChannelAttribute[]> {
        const attrs = await this.fetchAttributes(this.requireApiKey(channel.config.apiKey), this.categoryId(category))
        return attrs.map(a => ({
            id: String(a.attr_id),
            name: a.attr_name,
            category,
            type: a.attr_field_type || 'text',
            isNumber: a.attr_field_type === 'number',
            required: a.attr_type === 'm',
            filtering: false,
            dictionary: false
        }))
    }

    private async getCategoryConfig(channel: Channel, item: Item, emulate = false) {
        const {apiKey, ...config} = channel.config
        const safe = {...channel.toJSON(), config} as Channel
        for (const [key, mapping] of Object.entries<any>(safe.mappings || {})) {
            if (!mapping || mapping.deleted || !Array.isArray(mapping.valid) ||
                    !mapping.valid.map(String).includes(String(item.typeId))) continue

            if (mapping.visible?.length) {
                const isVisible = (source: Item) => {
                    const path = source.path.split('.')
                    return mapping.visible.some((id: unknown) => path.includes(String(id)))
                }
                if (mapping.visibleRelation) {
                    const sources = await Item.findAll({
                        where: {tenantId: channel.tenantId},
                        include: [{model: ItemRelation, as: 'sourceRelation', required: true, where: {
                            tenantId: channel.tenantId, relationId: mapping.visibleRelation, targetId: item.id
                        }}]
                    })
                    if (!sources.some(source => isVisible(source) &&
                        this.categoryId(mapping.id ?? key) === Number(source.identifier.replace(/^cat_/, '')))) continue
                } else if (!isVisible(item)) continue
            } else if (mapping.categoryExpr) {
                if (emulate) throw new Error(emulationExpressionError)
                if (!await this.evaluateExpression(safe, item, mapping.categoryExpr)) continue
            } else {
                const value = item.values?.[mapping.categoryAttr]
                const expected = mapping.categoryAttrValue
                if (!mapping.categoryAttr || value == null || expected == null || String(value) !== String(expected)) continue
            }

            return {safe, key, mapping}
        }
        throw new Error('Не найдена категория НК для товара')
    }

    private async processItemInCategory(
        {safe, key, mapping}: Awaited<ReturnType<NkChannelHandler['getCategoryConfig']>>,
        item: Item, language: string, emulate = false
    ) {
        const fields: Record<string,any> = Object.create(null)
        for (const field of mapping.attributes || []) {
            if (field.deleted || !(field.attrIdent || field.expr)) continue
            if (emulate && field.expr?.trim()) throw new Error(emulationExpressionError)
            fields[field.id] = await this.getValueByMapping(safe, field, item, language)
        }
        return {catId:this.categoryId(mapping.id ?? key), fields}
    }

    // Persist the intention before POST. A lost acknowledgement must never become a second create.
    private async exportQueue(
        rows: Row[], run: RunContext, channel: Channel, language: string, seen: Set<string>, mode: ExportMode
    ) {
        let batch: {row: Row; request: Prepared}[] = []
        let bytes = 2
        const preview = {prepared:0, errors:0, firstError:''}
        const maxBytes = 25000000
        const flush = async () => {
            const pending = batch
            batch = []
            bytes = 2
            if (mode.kind === 'preview') {
                if (pending.length) mode.logBatch(pending.map(({request}) => request.entry))
                preview.prepared += pending.length
                return
            }
            const accepted: Row[] = []
            for (const {row,request} of pending) {
                const nk = {...request, token:randomUUID(), index:accepted.length}
                if (await this.saveItemState(run, row, {...row.state, status:4, message:'НК: отправка, результат ещё не подтверждён', nk})) accepted.push(row)
            }
            if (!accepted.length) return
            let feedId: string
            try {
                feedId = await this.withRateLimit(() => this.submitFeed(mode.apiKey, accepted.map(row => row.state.nk!.entry)))
            } catch (error: any) {
                const rejected = error?.ambiguous === false
                for (const row of accepted) {
                    await this.saveItemState(run, row, {...row.state, status:rejected ? 3 : 4, nk:rejected ? undefined : row.state.nk,
                        message:rejected ? this.explainError(error, run.redact) : 'НК: неизвестен результат отправки. Проверьте карточку вручную.'})
                }
                return
            }
            for (const row of accepted) {
                const nk = {...row.state.nk!, feedId}
                await this.saveItemState(run, row, {...row.state, nk, message:`НК: фид ${feedId} в обработке`})
            }
        }

        const reject = async (row: Row, message: string) => {
            if (mode.kind === 'preview') {
                preview.errors++
                if (!preview.firstError) preview.firstError = message
            } else {
                await this.saveItemState(run, row, {...row.state, status:3, message, nk:undefined})
            }
        }

        for (const row of rows) {
            let request: Prepared
            try {
                request = await this.withRateLimit(() => this.prepareItem(channel, row.item, language, mode, run.gtinAttr, run.goodIdAttr))
            } catch (error) {
                await reject(row, this.explainError(error, run.redact))
                continue
            }
            const size = Buffer.byteLength(JSON.stringify(request.entry)) + 1
            if (size + 2 > maxBytes || seen.has(request.gtin)) {
                await reject(row, seen.has(request.gtin) ? 'Повторный GTIN в очереди НК' : 'Размер карточки превышает 25 МБ')
                continue
            }
            seen.add(request.gtin)
            if (batch.length >= 500 || bytes + size > maxBytes) await flush()
            batch.push({row,request})
            bytes += size
        }
        await flush()
        return mode.kind === 'preview' ? preview : undefined
    }

    private async withRateLimit<T>(operation: () => Promise<T>): Promise<T> {
        try {
            return await operation()
        } catch (error: any) {
            // Pause once per failed request, not once per item sharing that feed.
            if (error?.httpStatus === 429) {
                const ms = (error.retryAfter > 0 ? error.retryAfter : 300) * 1000
                await this.sleep(ms)
            }
            throw error
        }
    }

    private async readFeedStatus(apiKey: string, feedId: string) {
        const result = await this.fetchFeedStatus(apiKey, feedId)
        if (result.status !== 'Processing') return result
        await this.sleep(1500)
        return this.fetchFeedStatus(apiKey, feedId)
    }

    private explainError(error: unknown, redact: (text: string) => string): string {
        return redact(error instanceof Error ? error.message : 'Ошибка НК').slice(0,1000)
    }

    private async syncJob(rows: Row[], run: RunContext, apiKey: string) {
        const statuses = new Map<string, Promise<any>>()
        for (const row of rows) await this.syncItem(row, run, apiKey, statuses)
    }

    private async syncItem(row: Row, run: RunContext, apiKey: string, statuses: Map<string, Promise<any>>) {
        const attempt = row.state.nk!
        const feedId = attempt.feedId!
        let status = 4
        let message = 'НК: ожидается подтверждение сохранения'
        let id: string | undefined
        try {
            if (!statuses.has(feedId)) statuses.set(feedId, this.withRateLimit(() => this.readFeedStatus(apiKey, feedId)))
            const result = this.evaluateFeed(await statuses.get(feedId), attempt.index, attempt.gtin)
            if (result.state === 'error') {
                status = 3
                message = result.message
            } else if (result.state === 'verify') {
                id = await this.withRateLimit(() => this.verifyFeedItem(apiKey, attempt))
                if (id) {
                    status = 2
                    message = 'НК: черновик сохранён'
                }
            } else if (result.message) message = result.message
        } catch (error) {
            message = this.explainError(error, run.redact)
        }
        await this.saveItemState(run, row, {...row.state, status, message, syncedAt:Date.now(), nk:status === 4 ? attempt : undefined}, id)
    }

    private findProducts(apiKey: string, gtin: string, goodId?: string) {
        return goodId ? this.fetchProducts(apiKey, 'good_ids', [goodId]) : this.fetchProducts(apiKey, 'gtins', [gtin])
    }

    private async prepareItem(channel: Channel, item: Item, language: string, mode: ExportMode, gtinAttr: string, goodIdAttr: string): Promise<Prepared> {
        const gtin = item.values[gtinAttr]
        if (typeof gtin !== 'string' || !gtin.trim()) throw new Error('Не заполнен GTIN')
        if (!/^\d{8,14}$/.test(gtin)) throw new Error('Некорректный GTIN')
        const goodId = String(item.values[goodIdAttr] ?? '') || undefined
        if (goodId && !/^[1-9]\d*$/.test(goodId)) throw new Error('Некорректный good_id')
        const emulate = mode.kind === 'preview'
        const categoryConfig = await this.getCategoryConfig(channel, item, emulate)
        const mapping = await this.processItemInCategory(categoryConfig, item, language, emulate)
        if (mode.kind === 'preview') return {entry:this.buildEntry({...mapping,gtin,goodId},true),gtin,goodId,gtinAttr,goodIdAttr}
        const matches = await this.findProducts(mode.apiKey, gtin, goodId)
        if (!goodId && matches.length) throw new Error('GTIN уже есть в НК. Укажите проверенный good_id: '+matches.map(p=>p.good_id).join(', '))
        if (goodId && matches.length !== 1) throw new Error('Не удалось подтвердить good_id')
        const entry = this.buildEntry({...mapping,gtin,goodId,existing:matches[0]})
        return {entry,gtin,goodId,gtinAttr,goodIdAttr}
    }

    private async saveItemState(
        { tenantId, identifier, gtinAttr, goodIdAttr, idAttr, redact }: RunContext, row: Row, state: State, id?: string
    ): Promise<boolean> {
        return sequelize.transaction(async transaction => {
            const item = await Item.findOne({where:{tenantId,id:row.item.id}, transaction, lock:true})
            if (!item || !isDeepStrictEqual(item.channels[identifier],row.state)) return false
            if (row.state.status === 1 && item.updatedAt.getTime() !== row.item.updatedAt.getTime()) return false
            if (id) {
                const attempt = row.state.nk!
                const current = String(item.values[goodIdAttr] ?? '')
                if (attempt.gtinAttr !== gtinAttr || attempt.goodIdAttr !== goodIdAttr || item.values[gtinAttr] !== attempt.gtin ||
                        (current && current !== id) || (attempt.goodId && current !== attempt.goodId)) {
                    state = {...state,status:3,message:'Связь с НК изменилась. Проверьте GTIN и good_id'}
                } else if (!current) {
                    item.values = {...item.values,[goodIdAttr]:idAttr.type === 3 ? Number(id) : id}
                }
            }
            const saved = JSON.parse(JSON.stringify({...state,message:redact(state.message || '').slice(0,1000)}))
            item.channels = {...item.channels,[identifier]:saved}
            await item.save({transaction,fields:['channels','values']})
            row.state = saved
            return true
        })
    }

    private async verifyFeedItem(apiKey: string, { gtin, goodId, entry }: Prepared): Promise<string | undefined> {
        const found = await this.findProducts(apiKey, gtin, goodId)
        if (found.length !== 1 || !this.matchesEntry(entry, found[0])) return undefined
        const id = String(found[0].good_id)
        return goodId && goodId !== id ? undefined : id
    }
}