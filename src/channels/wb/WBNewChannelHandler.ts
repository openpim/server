import { Channel, ChannelExecution } from '../../models/channels'
import { ChannelAttribute, ChannelCategory, ChannelHandler } from '../ChannelHandler'
import fetch from 'node-fetch'
const FormData = require('form-data')
import NodeCache = require('node-cache')
import { Item } from '../../models/items'
import logger from "../../logger"
import { sequelize } from '../../models'
import * as uuid from "uuid"
import * as fs from 'fs'
import { Op, Transaction } from 'sequelize'
import { ItemRelation } from '../../models/itemRelations'
import { request } from 'http'
import { ModelManager, ModelsManager } from '../../models/manager'

interface JobContext {
    log: string
    variantParent?: string
    variantRequest?: any
    variantItems?: [Item]
}

export class WBNewChannelHandler extends ChannelHandler {
    private cache = new NodeCache({useClones: false});

    public async processChannel(channel: Channel, language: string, data: any): Promise<void> {
        
        const chanExec = await this.createExecution(channel)

        const context: JobContext = {log: ''}

        if (!channel.config.wbToken) {
            await this.finishExecution(channel, chanExec, 3, 'Не введен API token в конфигурации канала')
            return
        }

        if (!channel.config.imtIDAttr) {
            await this.finishExecution(channel, chanExec, 3, 'Не введен атрибут где хранить imtID')
            return
        }

        if (!channel.config.nmIDAttr) {
            await this.finishExecution(channel, chanExec, 3, 'Не введен атрибут где хранить nmID')
            return
        }

        if (!channel.config.wbCodeAttr) {
            await this.finishExecution(channel, chanExec, 3, 'Не введен атрибут где находится артикул товара')
            return
        }
        try {
            if (!data) {
                const query:any = {}
                query[channel.identifier] = {status: 1}
                let items = await Item.findAndCountAll({ 
                    where: { tenantId: channel.tenantId, channels: query},
                    order: [['parentIdentifier', 'ASC'], ['id', 'ASC']]
                })
                context.log += 'Найдено ' + items.count +' записей для обработки \n\n'
                for (let i = 0; i < items.rows.length; i++) {
                    const item = items.rows[i];
                    await this.processItem(channel, item, language, context)
                    context.log += '\n\n'
                }
            } else if (data.sync) {
                await this.syncJob(channel, context, data, language)
            }

            await this.finishExecution(channel, chanExec, 2, context.log)
        } catch (err) {
            logger.error("Error on channel processing", err)
            context.log += 'Ошибка запуска канала - '+ JSON.stringify(err)
            await this.finishExecution(channel, chanExec, 3, context.log)
        }
    }

    async syncJob(channel: Channel, context: JobContext, data: any, language: string) {
        context.log += 'Запущена синхронизация с WB\n'

        const wbCodeAttr = channel.config.wbCodeAttr
        if (!wbCodeAttr) {
            context.log += 'Ошибка, не введен Атрибут где находится артикул товара в конфигурации канала\n'
            return 
        }

        let singleItem = null
        if (data.item) singleItem = await Item.findByPk(data.item)

        let nextErrors = true
        const erroReq:any = {
            "cursor": {
                "limit": 100
            },
            "order": {
                "ascending": true
            }
        }
        const processedItems = []
        do {
            const errorsResp = await fetch('https://content-api.wildberries.ru/content/v2/cards/error/list', {
                method: 'post',
                body:    JSON.stringify(erroReq),
                headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
            })
            const errorsJson = await errorsResp.json()
            const serverConfig = ModelManager.getServerConfig()
            if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay*5)
            nextErrors = errorsJson.data.cursor.next
            erroReq.cursor.updatedAt = errorsJson.data.cursor.updatedAt
            erroReq.cursor.batchUUID = errorsJson.data.cursor.batchUUID

            let msg = "Загружено "+errorsJson.data.items.length+" ошибок"
            logger.info(msg)
            if (channel.config.debug) context.log += msg+'\n'
            for (let i = 0; i < errorsJson.data.items.length; i++) {
                const error = errorsJson.data.items[i];

                for (const key in error.errors) {
                    const errorVendorCode = key
                    let msg = `Обрабатывается ошибка для товара "${key}" -> ${JSON.stringify(error.errors[key])}`
                    logger.info(msg)
                    if (channel.config.debug) context.log += msg+'\n'

                    if (singleItem && singleItem.values[channel.config.wbCodeAttr] != errorVendorCode) continue
                    
                    const query:any = {}
                    query[wbCodeAttr] = errorVendorCode
                    let item = await Item.findOne({ 
                        where: { tenantId: channel.tenantId, values: query, [Op.or] : channel.visible.map((parentId:any) => {return {path: {[Op.regexp]: '*.'+parentId+'.*'}}})} 
                    })
                    if (!item) {
                        let msg = "Ошибка, не найден товар по артикулу для синхронизации: " + errorVendorCode
                        logger.info(msg)
                        context.log += msg+'\n'
                    } else {
                        if (item.channels[channel.identifier] && item.channels[channel.identifier].status != 1) {
                            processedItems.push(item.identifier)

                            item.channels[channel.identifier].status = 3
                            item.channels[channel.identifier].wbError = true
                            item.channels[channel.identifier].message = JSON.stringify(error.errors[key])
                            data.syncedAt = Date.now()
                            item.changed('channels', true)
                            await item.save()
                            let msg = "Ошибка, для товара: " + errorVendorCode + ", " + item.channels[channel.identifier].message
                            logger.info(msg)
                            context.log += msg+'\n'
                        }
                    }
                }
            }
        } while (nextErrors)


        if (data.item) {
            if (singleItem) {
                await this.syncItems(channel, [singleItem], context, true, language, processedItems)
            }
        } else {
            const query:any = {}
            query[channel.identifier] = { status: {[Op.ne]: null }}
            let items = await Item.findAll({ 
                where: { tenantId: channel.tenantId, channels: query} 
            })
            context.log += 'Найдено ' + items.length +' записей для обработки \n\n'
            await this.syncItems(channel, items, context, false, language, processedItems)
        }
        context.log += 'Cинхронизация закончена'
    }

    async syncItems(channel: Channel, items: Item[], context: JobContext, singleSync: boolean, language: string, processedItems: string[]) {
        if (singleSync) {
            const item = items[0]
            context.log += 'Обрабатывается товар c идентификатором: [' + item.identifier + ']\n'
            
            if (item.channels[channel.identifier]) {
                const chanData = item.channels[channel.identifier]
                if (chanData && chanData.status === 3 && !item.channels[channel.identifier]?.wbError) {
                    // если прочитать статус когда ошибка то он затрет ошибку
                    context.log += 'Статус товара - ошибка, синхронизация не будет проводиться \n'
                    return
                }
                if (chanData && chanData.status == 1) {
                    context.log += 'Статус товара - в отправке, синхронизация не будет проводиться \n'
                    return
                }
    
                const article = item.values[channel.config.wbCodeAttr]
                if (!article) {
                    item.channels[channel.identifier].status = 3
                    item.channels[channel.identifier].wbError = false
                    item.channels[channel.identifier].message = 'Не найдено значение артикула товара в атрибуте: ' + channel.config.wbCodeAttr
                } else {
                    const url = 'https://content-api.wildberries.ru/content/v2/get/cards/list'
                    const request = {	
                        settings: {
                            filter: {
                                withPhoto: -1,
                                textSearch: ''+article
                            }
                        }
                    }
        
                    const serverConfig = ModelManager.getServerConfig()
                    if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
    
                    let msg = "Запрос на WB: " + url + " => " + JSON.stringify(request)
                    logger.info(msg)
                    if (channel.config.debug) context.log += msg+'\n'
                    const res = await fetch(url, {
                        method: 'post',
                        body:    JSON.stringify(request),
                        headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
                    })
        
                    this.logHeaders(res)
                    if (res.status !== 200) {
                        const msg = 'Ошибка запроса на Wildberries: ' + res.statusText
                        context.log += msg                      
                        return
                    } else {
                        const json = await res.json()
                        const tst = json.cards.find((card:any) => card.vendorCode == ''+article)
                        if (!tst) {
                            const msg = 'По данному запросу ничего не найдено'
                            logger.info(msg)
                            context.log += msg
                            return
                        }

                        await this.processItemSync(channel, items, context, language, {cards:[tst]}, processedItems)
                    }
                }
            } else {
                context.log += '  товар c идентификатором ' + item.identifier + ' не требует синхронизации \n'
            }
        } else {
            let pageSize = 0
            const limit = 100
            let updatedAt
            let nmID
            do {
                let cursor:any = { limit: limit }
                if (updatedAt && nmID) cursor = { limit: limit, updatedAt: updatedAt, nmID: nmID }
                const url = 'https://content-api.wildberries.ru/content/v2/get/cards/list'
                const request = {
                    settings: {
                        cursor: cursor,
                        filter: {
                            withPhoto: -1
                        }
                    }
                }

                const serverConfig = ModelManager.getServerConfig()
                if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)

                let msg = "Запрос на WB: " + url + " => " + JSON.stringify(request)
                logger.info(msg)
                if (channel.config.debug) context.log += msg + '\n'
                const res = await fetch(url, {
                    method: 'post',
                    body: JSON.stringify(request),
                    headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
                })

                this.logHeaders(res)
                if (res.status !== 200) {
                    const msg = 'Ошибка запроса на Wildberries: ' + res.statusText
                    logger.info(msg)
                    context.log += msg
                    return
                } else {
                    const json = await res.json()
                    if (json.cards.length === 0) {
                        const msg = 'По данному запросу ничего не найдено'
                        logger.info(msg)
                        context.log += msg
                        return
                    }

                    await this.processItemSync(channel, items, context, language, json, processedItems)

                    pageSize = json.cursor.total
                    updatedAt = json.cursor.updatedAt
                    nmID = json.cursor.nmID
                }
            } while (pageSize === limit)
        }
    }

    async processItemSync(channel: Channel, items: Item[], context: JobContext, language: string, json: any, processedItems: string[]) {
        let msg = `Получено ${json.cards.length} карточек\n`
        if (channel.config.debug) context.log += msg
        logger.info(msg)

        for (const card of json.cards) {
            let item:any = items.find(elem => elem.values[channel.config.wbCodeAttr] == card.vendorCode)
            if (card.imtID) {
                msg = `Обрабатывается карточка: nmID: ${card.nmID}, imtID: ${card.imtID}, vendorCode: ${card.vendorCode}\n`
                if (channel.config.debug) context.log += msg
                logger.info(msg)
                if (item) {
                    item = await Item.findByPk(item.id) // refresh item from DB (other channels can already change it)

                    msg = `Найден товар: ${item.identifier}\n`
                    if (channel.config.debug) context.log += msg
                    logger.info(msg)

                    if (!item.channels[channel.identifier]) {
                        msg = 'у товара: ' + item.identifier + ' нет выгрузки в канал, синхронизация не будет проводиться \n'
                        if (channel.config.debug) context.log += msg
                        logger.info(msg)
                        continue
                    }

                    if (item.channels[channel.identifier] && item.channels[channel.identifier].status == 1) {
                        msg = 'товар: ' + item.identifier + ' в статусе отправки, синхронизация не будет проводиться \n'
                        if (channel.config.debug) context.log += msg
                        logger.info(msg)
                        continue
                    }

                    const chanData = item.channels[channel.identifier]
                    if (chanData && chanData.status === 3 && !item.channels[channel.identifier]?.wbError) {
                        // если прочитать статус когда ошибка то он затрет ошибку
                        msg = 'Статус товара - ошибка, синхронизация не будет проводиться \n'
                        if (channel.config.debug) context.log += msg
                        logger.info(msg)
                        continue
                    }
                    if (!processedItems.includes(item.identifier)) {
                        let status = 2
                        // if item was created first time (imtIDAttr is empty) send it agin to WB to send images (images can be assigned only to existing items)
                        if (channel.config.imtIDAttr && !item.values[channel.config.imtIDAttr]) status = 1
                        if (item.channels[channel.identifier].status != status) {
                            item.channels[channel.identifier].status = status
                            item.channels[channel.identifier].wbError = false
                            item.channels[channel.identifier].message = ""
                            item.channels[channel.identifier].syncedAt = Date.now()
                            item.changed('channels', true)
                        }
                        msg = `Результат синхронизации: ${JSON.stringify(item.channels[channel.identifier])}\n`
                        if (channel.config.debug) context.log += msg
                        logger.info(msg)
                    }
                    
                    let changed = false
                    if (channel.config.imtIDAttr && (!item.values[channel.config.imtIDAttr] || item.values[channel.config.imtIDAttr] != card.imtID)) {
                        item.values[channel.config.imtIDAttr] = card.imtID
                        changed = true
                    }
                    if (channel.config.nmIDAttr && (!item.values[channel.config.nmIDAttr] || item.values[channel.config.nmIDAttr] != card.nmID || !item.channels[channel.identifier].url)) {
                        item.values[channel.config.nmIDAttr] = card.nmID
                        changed = true
                        item.channels[channel.identifier].url = `https://www.wildberries.ru/catalog/${item.values[channel.config.nmIDAttr]}/detail.aspx`
                        item.changed('channels', true)
                    }
                    if (channel.config.wbBarcodeAttr) {
                        const categoryConfig = await this.getCategoryConfig(channel, item)
                        if (categoryConfig) {
                            const barcodeConfig = categoryConfig.attributes.find((elem: any) => elem.id === '#barcode')
                            const barcode = await this.getValueByMapping(channel, barcodeConfig, item, language)

                            if (!barcode && !item.values[channel.config.wbBarcodeAttr]) {
                                item.values[channel.config.wbBarcodeAttr] = card.sizes[0].skus[0]
                                changed = true
                            }
                        }
                    }

                    if (channel.config.wbAttrContentRating && channel.config.wbGetContentRating && item.values[channel.config.nmIDAttr]) {
                        const nmId = item.values[channel.config.nmIDAttr]
                        const urlRating = `https://feedbacks-api.wildberries.ru/api/v1/feedbacks/products/rating/nmid?nmId=${nmId}`
                        const logRating = "Sending request to WB: " + urlRating + " => nmId = " + JSON.stringify(nmId)
                        logger.info(logRating)
                        if (channel.config.debug) context.log += logRating + '\n'

                        const serverConfig = ModelManager.getServerConfig()
                        if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
    
                        const resRating = await fetch(urlRating, {
                            method: 'get',
                            headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken }
                        })
    
                        this.logHeaders(resRating)
                        if (resRating.status !== 200) {
                            const msg = 'Ошибка запроса на WB при получении средней оценки товара: ' + resRating.statusText
                            context.log += msg + '\n'
                            logger.error(msg)
                        } else {
                            const dataRating = await resRating.json()
                            logger.info('Received data: ' + JSON.stringify(dataRating))
                            if (channel.config.debug) context.log += 'Received data: ' + JSON.stringify(dataRating) + '\n'
                            context.log += 'Товар c идентификатором ' + item.identifier + ' обрабатывается\n'
        
                            if (!item.values[channel.config.wbAttrContentRating]) {
                                item.values[channel.config.wbAttrContentRating] = '' + dataRating.data?.valuation
                                changed = true
                            }
                        }
                    }
                    if (changed) item.changed('values', true)

                    await sequelize.transaction(async (t) => {
                        await item.save({ transaction: t })
                        await this.syncCertificateStatuses(channel, item, card.documents, context, language, t)
                    })
                } else {
                    let msg = "Ошибка, не найден товар по артикулу для синхронизации: " + card.vendorCode
                    context.log += msg+'\n'
                }
            } else {
                context.log += 'новых данных не получено\n'
            }
        }
    }

    private getWBVerdictValue(verdict: any): string | undefined {
        if (verdict?.verified !== true) return 'awaiting_verification'
        if (verdict.status === 1) return 'approved'
        if (verdict.status === 2) {
            const reason = typeof verdict.reason === 'string' ? verdict.reason.trim() : ''
            return reason || 'unknown'
        }
        return undefined
    }

    private async syncCertificateStatuses(channel: Channel, item: Item, documents: any, context: JobContext, language: string, transaction: Transaction) {
        if (!channel.config.wbGetCertificateStatus) return

        // The overall verdict also includes non-document checks; it belongs in
        // the job log and must never replace a certificate's own verdict.
        const overallStatus = this.getWBVerdictValue(documents?.overallVerdict)
        context.log += `Общий результат проверки карточки ${item.identifier}: ${overallStatus === undefined ? 'проверка не завершена' : overallStatus}\n`

        const statusAttr = channel.config.wbCertificateStatusAttr
        const numberAttr = channel.config.wbCertificateNumberAttr
        const relationIds: number[] = Array.isArray(channel.config.wbCertificateRelations)
            ? [...new Set<number>(channel.config.wbCertificateRelations.map(Number))].filter(id => Number.isSafeInteger(id) && id > 0)
            : []
        if (!statusAttr || !numberAttr || relationIds.length === 0) {
            context.log += 'Не настроены атрибуты или зависимости для получения статусов сертификатов\n'
            return
        }
        const statusAttribute = ModelsManager.getInstance().getModelManager(channel.tenantId).getAttributeByIdentifier(statusAttr, true)?.attr
        if (!statusAttribute || statusAttribute.type !== 1 || !Array.isArray(statusAttribute.relations)
            || !relationIds.every(id => statusAttribute.relations.map(Number).includes(id))) {
            context.log += `Атрибут статуса сертификата ${statusAttr} должен быть текстовым и доступным на всех выбранных зависимостях\n`
            return
        }
        if (!Array.isArray(documents?.items) || documents.items.length === 0) return

        const relations = await ItemRelation.findAll({
            where: {
                tenantId: channel.tenantId,
                relationId: { [Op.in]: relationIds },
                [Op.or]: [{ itemId: item.id }, { targetId: item.id }]
            },
            transaction
        })
        if (relations.length === 0) return

        const certificateIds = [...new Set(relations.map(relation => relation.itemId === item.id ? relation.targetId : relation.itemId))]
        const certificates = await Item.findAll({
            where: { tenantId: channel.tenantId, id: { [Op.in]: certificateIds } },
            transaction
        })
        const certificatesById = new Map(certificates.map(certificate => [certificate.id, certificate]))
        for (const relation of relations) {
            const certificateId = relation.itemId === item.id ? relation.targetId : relation.itemId
            const certificate = certificatesById.get(certificateId)
            let number = certificate?.values?.[numberAttr]
            if (number && typeof number === 'object') number = number[language]
            if (typeof number !== 'string' && typeof number !== 'number') continue
            number = String(number).trim()
            if (!number) continue

            const matches = documents.items.filter((document: any) => typeof document?.number === 'string' && document.number.trim() === number)
            if (matches.length === 0) continue
            // If WB returned several documents with this number, a failed or
            // unfinished check must not be hidden by another successful check.
            const errors = matches.filter((document: any) => document.verdict?.verified === true && document.verdict.status === 2)
                .map((document: any) => this.getWBVerdictValue(document.verdict))
            const results = matches.map((document: any) => this.getWBVerdictValue(document.verdict))
            const value = errors.length > 0 ? [...new Set(errors)].join('; ')
                : results.includes('awaiting_verification') ? 'awaiting_verification'
                    : results.every((result: any) => result === 'approved') ? 'approved' : undefined
            if (value === undefined) continue
            const previous = relation.values?.[statusAttr]
            if ((statusAttribute.languageDependent ? previous?.[language] : previous) === value) continue

            const localized = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
            relation.values = { ...relation.values, [statusAttr]: statusAttribute.languageDependent ? { ...localized, [language]: value } : value }
            relation.changed('values', true)
            await relation.save({ transaction })
            context.log += `Сертификат ${number}, зависимость ${relation.identifier}: ${value}\n`
        }
    }

    async getCategoryConfig(channel: Channel, item: Item) {
        for (const categoryId in channel.mappings) {
            const categoryConfig = channel.mappings[categoryId]

            if (categoryConfig.valid && categoryConfig.valid.length > 0 && ( 
                (categoryConfig.visible && categoryConfig.visible.length > 0) || categoryConfig.categoryExpr || (categoryConfig.categoryAttr && categoryConfig.categoryAttrValue)) ) {
                const pathArr = item.path.split('.')
                const tstType = categoryConfig.valid.includes(item.typeId) || categoryConfig.valid.includes(''+item.typeId)
                if (tstType) {
                    let tst = null
                    if (categoryConfig.visible && categoryConfig.visible.length > 0) {
                        if (categoryConfig.visibleRelation) {
                            let sources = await Item.findAll({ 
                                where: { tenantId: channel.tenantId, '$sourceRelation.relationId$': categoryConfig.visibleRelation, '$sourceRelation.targetId$': item.id },
                                include: [{model: ItemRelation, as: 'sourceRelation'}]
                            })
                            tst = sources.some(source => {
                                const pathArr = source.path.split('.')
                                return categoryConfig.visible.find((elem:any) => pathArr.includes(''+elem))
                            })
                        } else {
                            tst = categoryConfig.visible.find((elem:any) => pathArr.includes(''+elem))
                        }
                    } else if (categoryConfig.categoryExpr) {
                        tst = await this.evaluateExpression(channel, item, categoryConfig.categoryExpr)
                    } else {
                        tst = item.values[categoryConfig.categoryAttr] && item.values[categoryConfig.categoryAttr] == categoryConfig.categoryAttrValue
                    }
                    if (tst) {
                        return categoryConfig
                    }
                }
            }
        }
        return null
    }

    async processItem(channel: Channel, item: Item, language: string, context: JobContext) {
        context.log += 'Обрабатывается запись с идентификатором: ' + item.identifier +'\n'
        const categoryConfig = await this.getCategoryConfig(channel, item)
        if (categoryConfig) {
            try {
                await this.processItemInCategory(channel, item, categoryConfig, language, context)
                await sequelize.transaction(async (t) => {
                    await item.save({ transaction: t })
                })

                // await new Promise(resolve => setTimeout(resolve, 5000))
            } catch (err: any) {
                logger.error("Failed to process item with id: " + item.id + " for tenant: " + item.tenantId, err)
                const data = item.channels[channel.identifier]
                data.status = 3
                data.wbError = false
                data.message = `Ошибка обработки товара: ${err.message}`
                context.log += data.message+'\n'
                item.changed('channels', true)
                await sequelize.transaction(async (t) => {
                    await item.save({transaction: t})
                })
            }
        } else {
            context.log += 'Запись с идентификатором: ' + item.identifier + ' не подходит под конфигурацию канала.\n'
            const data = item.channels[channel.identifier]
            data.status = 3
            data.wbError = false
            data.message = 'Этот объект не подходит ни под одну категорию из этого канала.'
            context.log += 'Запись с идентификатором:' + item.identifier + ' не подходит ни под одну категорию из этого канала.\n'
            item.changed('channels', true)
            await sequelize.transaction(async (t) => {
                await item.save({transaction: t})
            })
        }
    }

    async processItemInCategory(channel: Channel, item: Item, categoryConfig: any, language: string, context: JobContext) {
        context.log += 'Найдена категория "' + categoryConfig.name +'" для записи с идентификатором: ' + item.identifier + '\n'

        const data = item.channels[channel.identifier]
        data.category = categoryConfig.id
        
        const productCodeConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#productCode')
        let productCode = await this.getValueByMapping(channel, productCodeConfig, item, language)
        if (!productCode) {
            const msg = 'Не введена конфигурация для "Артикула товара" для категории: ' + categoryConfig.name
            context.log += msg
            this.reportError(channel, item, msg)
            return
        }
        productCode = ''+productCode

        const barcodeConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#barcode')
        const barcode = await this.getValueByMapping(channel, barcodeConfig, item, language)
        if (!barcode && !channel.config.barcodeBool) {
            const msg = 'Не введена конфигурация для "Баркода" для категории: ' + categoryConfig.name
            context.log += msg
            this.reportError(channel, item, msg)
            return
        }

        const titleConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#title')
        const title = await this.getValueByMapping(channel, titleConfig, item, language)

        const descriptionConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#description')
        const description = await this.getValueByMapping(channel, descriptionConfig, item, language)

        const brandConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#brand')
        const brand = await this.getValueByMapping(channel, brandConfig, item, language)

        const lengthConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#length')
        const length = await this.getValueByMapping(channel, lengthConfig, item, language)

        const widthConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#width')
        const width = await this.getValueByMapping(channel, widthConfig, item, language)

        const heightConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#height')
        const height = await this.getValueByMapping(channel, heightConfig, item, language)

        const weightBruttoConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#weightBrutto')
        const weightBrutto = await this.getValueByMapping(channel, weightBruttoConfig, item, language)

        const kizMarkedConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#kizMarked')
        const kizMarked = await this.getValueByMapping(channel, kizMarkedConfig, item, language)

        const documentsConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#documents')
        const documents = await this.getValueByMapping(channel, documentsConfig, item, language)

        const serverConfig = ModelManager.getServerConfig()

        const nmID = item.values[channel.config.nmIDAttr]
        const priceConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#price')
        const price = await this.getValueByMapping(channel, priceConfig, item, language)

        const needKizConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#needKiz')
        const shouldUpdateNeedKiz = nmID && (needKizConfig?.attrIdent || needKizConfig?.expr?.trim())
        const needKiz = shouldUpdateNeedKiz ? await this.getValueByMapping(channel, needKizConfig, item, language) : undefined
        /*if (!nmID && !price) { 
            // price is necessary only for creation
            const msg = 'Не введена конфигурация для "Цены" для категории: ' + categoryConfig.name
            context.log += msg
            this.reportError(channel, item, msg)
            return
        }*/

        // request to WB
        let request: any = { vendorCode: productCode, dimensions: { length: length || 0, width: width || 0, height: height || 0, weightBrutto: weightBrutto || 0 }, characteristics: [], sizes: [{ wbSize: "", skus: barcode ? (Array.isArray(barcode) ? barcode : ['' + barcode]) : []}]}
        if (price) request.sizes[0].price = price
        
        if (nmID) {
            const existUrl = 'https://content-api.wildberries.ru/content/v2/get/cards/list'
            const existsBody = {	
                settings: {
                    filter: {
                        withPhoto: -1,
                        imtID: item.values[channel.config.imtIDAttr]
                    }
                }
            }

            if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
            let msg = "Sending request Windberries: " + existUrl + " => " + JSON.stringify(existsBody)
            logger.info(msg)
            if (channel.config.debug) context.log += msg+'\n'
            const resExisting = await fetch(existUrl, {
                method: 'post',
                body:    JSON.stringify(existsBody),
                headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
            })
            this.logHeaders(resExisting)
            if (resExisting.status !== 200) {
                const msg = 'Ошибка запроса на Wildberries - https://content-api.wildberries.ru/content/v2/get/cards/list: ' + resExisting.statusText
                context.log += msg                      
                const data = this.reportError(channel, item, msg)
                data.wbError = true
                return
            } else {
                const json = await resExisting.json()
                if (channel.config.debug) context.log += 'received response (load existing data):'+JSON.stringify(json).slice(0, 100)+'\n'
                const tst = json.cards.find((elem:any) => elem.nmID == nmID)
                if (tst) {
                    request = tst
                } else {
                    logger.warn('Failed to find existing product by code: '+productCode)
                }
                request.vendorCode = productCode
                request.dimensions.length = length || 0
                request.dimensions.width = width || 0
                request.dimensions.height = height || 0
                request.dimensions.weightBrutto = weightBrutto || 0
                request.sizes[0].skus = barcode ? (Array.isArray(barcode) ? barcode : ['' + barcode]) : []
            }

            request.nmID = parseInt(nmID)
        }

        if (title) request.title = title
        if (description) request.description = description
        if (brand) request.brand = brand
        if (kizMarked !== undefined && kizMarked !== null ) request.kizMarked = kizMarked
        if (typeof needKiz === 'boolean') request.needKiz = needKiz
        // A configured mapping without a boolean lets WB apply its default.
        else if (shouldUpdateNeedKiz) delete request.needKiz
        if (documents !== undefined && documents !== null ) request.documents = documents

        // atributes
        const create = item.values[channel.config.imtIDAttr] ? false : true
        for (let i = 0; i < categoryConfig.attributes.length; i++) {
            const attrConfig = categoryConfig.attributes[i];
            
            if (!attrConfig.id. startsWith('#')) {
                const attr = (await this.getAttributes(channel, categoryConfig.id)).find(elem => elem.id === attrConfig.id)
                if (!attr) {
                    logger.warn('Failed to find attribute in channel for attribute with id: ' + attrConfig.id)
                    continue
                }
                try {
                    const value = await this.getValueByMapping(channel, attrConfig, item, language)
                    if (!create) {
                        if (!request.characteristics) request.characteristics = []
                        this.clearPreviousValue(request.characteristics, attr.type)
                    }
                    if (value !== null && value !== undefined && value !== "" && value !== 0) {
                        const data:any = {}
                        data.id = attr.type
                        if (Array.isArray(value) && value.length > 0) {
                            data.value = attr.maxCount == 0 || attr.maxCount == 1 ? value[0] : value
                        } else {
                            data.value = attr.maxCount == 0 || attr.maxCount == 1 ? value : [value]
                        }
                        request.characteristics.push(data)
                    } else if (attr.required) {
                        const msg = 'Нет значения для обязательного атрибута "' + attr.name + '" для категории: ' + categoryConfig.name
                        context.log += msg                      
                        this.reportError(channel, item, msg)
                        return
                    }
                } catch (err:any) {
                    const msg = 'Ошибка вычисления атрибута "' + attr.name + '" для категории: ' + categoryConfig.name
                    logger.error(msg, err)
                    context.log += msg + ': ' + err.message        
                    this.reportError(channel, item, msg + ': ' + err.message)
                    return
                  }
            }
        }        

        if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
        const tst = await this.sendRequest(channel, item, request, context, categoryConfig.id)

        // images
        if (!create && tst) { // send images on update only because product is not exists at WB just after create
            if (!nmID) {
                let msg = "nmID is empty so images will not be send"
                logger.info(msg)
                if (channel.config.debug) context.log += msg+'\n'
            } else {
                const imageConfig = categoryConfig.attributes.find((elem:any) => elem.id === '#images')
                if (!imageConfig) return
                const images = await this.getValueByMapping(channel, imageConfig, item, language)
                if (images && images.length > 0) {
                    const existingVideoUrl = request.video ? request.video : null
                    const mediaData = [...images]
                    if (channel.config.saveVideos && existingVideoUrl && !mediaData.includes(existingVideoUrl)) {
                        mediaData.push(existingVideoUrl)
                    }
                    if (channel.config.saveVideos) {
                        const msg = existingVideoUrl
                            ? 'К фото из PIM добавлено текущее видео из кабинета WB'
                            : 'Флаг сохранения видео из кабинета WB включен, но видео в карточке не найдено'
                        logger.info(msg)
                        if (channel.config.debug) context.log += msg + '\n'
                    }
                    const imgRequest = {
                        "nmId": parseInt(nmID),
                        "data": mediaData
                        }
                    if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
                    const imgUrl = 'https://content-api.wildberries.ru/content/v3/media/save'
                    let msg = "Sending request Windberries: " + imgUrl + " => " + JSON.stringify(imgRequest)
                    logger.info(msg)
                    if (channel.config.debug) context.log += msg+'\n'

                    if (process.env.OPENPIM_WB_EMULATION === 'true') {
                        const msg = 'Включена эмуляция работы, сообщение не было послано на WB'
                        if (channel.config.debug) context.log += msg+'\n'
                        logger.info(msg)
                        return
                    }
            
                    const res = await fetch(imgUrl, {
                        method: 'post',
                        body:    JSON.stringify(imgRequest),
                        headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
                    })
                    msg = "Response status from Windberries: " + res.status
                    logger.info(msg)
                    this.logHeaders(res)
                    if (channel.config.debug) context.log += msg+'\n'
                    if (res.status !== 200) {
                        const msg = 'Ошибка запроса на Wildberries: ' + (await res.text())
                        context.log += msg                      
                        const data = this.reportError(channel, item, msg)
                        data.wbError = true
                        return
                    }
                }
            }
        }
    }

    private logHeaders(res: any) {
        for (const [key, value] of res.headers) {
            if (key.toLowerCase().startsWith('x-ratelimit')) logger.info(`${key}: ${value}`)
        }                        
    }

    private clearPreviousValue(arr: any[], type: string) {
        if (!arr) return
        const tst = arr.findIndex((elem:any) => elem.id == type)
        if (tst != -1) arr.splice(tst, 1)
    }

    async sendRequest(channel: Channel, item: Item, request: any, context: JobContext, categoryId: string) {
        const create = item.values[channel.config.nmIDAttr] ? false : true

        let grpItem = null
        if (channel.config.wbGroupAttr) {
            const grp = item.values[channel.config.wbGroupAttr]
            if (grp) {
                // find all items in this group
                const query:any = {}
                query[channel.config.wbGroupAttr] = grp
                let grpItems = await Item.findAll({where: { tenantId: channel.tenantId, values: query, id: {[Op.ne]: item.id} }})
                // find item already at WB
                grpItem = grpItems.find(elem => elem.values[channel.config.imtIDAttr])
                // find item already send to WB but without imtID yet
                if (!grpItem) grpItem = grpItems.find(elem => elem.channels[channel.identifier]?.status === 4 )
            }
        }

        let url = ''
        let req

        const idx = categoryId.indexOf('-')
        const objId = parseInt(categoryId.substring(idx+1))

        if (grpItem) {
            url = create ? 'https://content-api.wildberries.ru/content/v2/cards/upload/add' : 'https://content-api.wildberries.ru/content/v2/cards/update'
            req = create ? { imtID: item.values[channel.config.imtIDAttr], cardsToAdd: [request] } : [request]
        } else {
            url = create ? 'https://content-api.wildberries.ru/content/v2/cards/upload' : 'https://content-api.wildberries.ru/content/v2/cards/update'
            req = create ? [{subjectID: objId,variants:[request]}] : [request]
        }
        
        let msg = "Sending request Windberries: " + url + " => " + JSON.stringify(req)
        logger.info(msg)
        if (channel.config.debug) context.log += msg+'\n'

        if (process.env.OPENPIM_WB_EMULATION === 'true') {
            const msg = 'Включена эмуляция работы, сообщение не было послано на WB'
            if (channel.config.debug) context.log += msg+'\n'
            logger.info(msg)
            return true
        }

        const res = await fetch(url, {
            method: 'post',
            body:    JSON.stringify(req),
            headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
        })
        msg = "Response status from Windberries: " + res.status
        logger.info(msg)
        this.logHeaders(res)
        if (channel.config.debug) context.log += msg+'\n'
        if (res.status !== 200) {
            const msg = 'Ошибка запроса на Wildberries: ' + (await res.text())
            context.log += msg                      
            const data = this.reportError(channel, item, msg)
            data.wbError = true
            return false
        } else {
            const json = await res.json()
            if (channel.config.debug) context.log += 'received response:'+JSON.stringify(json)+'\n'
            if (json.error) {
                const msg = 'Ошибка запроса на Wildberries: ' + json.error.message
                const data = this.reportError(channel, item, msg)
                data.wbError = true
                context.log += msg                      
                logger.info("Error from Windberries: " + JSON.stringify(json))
                return false
            } else {
                context.log += 'Запись с идентификатором: ' + item.identifier + ' обработана успешно.\n'
                const data = item.channels[channel.identifier]
                data.status = 4
                data.wbError = false
                data.message = ''
                data.syncedAt = Date.now()
                item.changed('channels', true)
                return true
            }
        }
    }

    public async getCategories(channel: Channel): Promise<{list: ChannelCategory[]|null, tree: ChannelCategory|null}> {
        let tree:ChannelCategory | undefined = this.cache.get('categories')
        if (!tree) {
            const url = 'https://content-api.wildberries.ru/content/v2/object/parent/all'
            logger.info("Sending GET request to WB: " + url)
            const res = await fetch(url, {
                method: 'get',
                headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
            })
            const json = await res.json()
            if (channel.config.debug) logger.info('WB response: '+JSON.stringify(json))
            const data:ChannelCategory[] = Object.values(json.data).map((value:any) => { return {id: 'cat_'+value.id, name: value.name, children: []} })

            let offset = 0
            let length = 0
            const serverConfig = ModelManager.getServerConfig()
            do {
                if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)
                const url2 = 'https://content-api.wildberries.ru/content/v2/object/all?limit=1000&offset='+offset
                logger.info("Sending GET request to WB: " + url2)
                const res2 = await fetch(url2, {
                    method: 'get',
                    headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
                })
                const json2 = await res2.json()
                if (channel.config.debug) logger.info('WB response2: '+JSON.stringify(json2))

                for(const obj of json2.data) {
                    const cat = 'cat_'+obj.parentID
                    const parent = data.find(elem => elem.id === cat)
                    if (!parent) {
                        logger.warning(`Failed to find parent for ${JSON.stringify(obj)}`)
                    } else {
                        parent.children!.push({id: parent.id+'-'+obj.subjectID, name: obj.subjectName, children: []})
                    }
                }

                length = json2.data.length
                offset += 1000
            } while (length > 0)

            tree  = {id: '', name: 'root', children: data.filter(elem => elem.children!.length > 0)}
            this.cache.set('categories', tree, 12*60*60)
        }
        return { list: null, tree: tree }
    }
    
    public async getAttributes(channel: Channel, categoryId: string): Promise<ChannelAttribute[]> {
        let data = this.cache.get('attr_'+categoryId)
        if (!data) {
            const idx = categoryId.indexOf('-')
            const objId = categoryId.substring(idx+1)

            const serverConfig = ModelManager.getServerConfig()
            if (serverConfig.wbRequestDelay) await this.sleep(serverConfig.wbRequestDelay)

            const res = await fetch('https://content-api.wildberries.ru/content/v2/object/charcs/' + objId, {
                method: 'get',
                body:    JSON.stringify(request),
                headers: { 'Content-Type': 'application/json', 'Authorization': channel.config.wbToken },
            })
            const json = await res.json()
            data = Object.values(json.data).map((data:any) => { 
                return { 
                    id: 'wbattr_'+data.charcID, 
                    type: data.charcID,
                    description: 'id: '+data.charcID+', category: '+objId,
                    isNumber: data.charcType === 1 || data.charcType === 0 ? false : true,
                    name: data.name + (data.unitName ? ' (' + data.unitName + ')' : '') + (data.charcType === 4 ? ' [число]' : ''),
                    category: categoryId,
                    required: data.required,
                    maxCount: data.maxCount,
                    dictionary: false
                    // dictionaryLink: data.dictionary ? 'https://content-suppliers.wildberries.ru/ns/characteristics-configurator-api/content-configurator/api/v1/directory/' + encodeURIComponent(data.dictionary.substring(1)) + '?lang=ru&top=500' : null
                } 
            } )

            this.cache.set('attr_'+categoryId, data, 3600)
        }
        return <ChannelAttribute[]>data
    }
}
