import XRegExp = require("xregexp")
import { ModelManager, ModelsManager } from "../models/manager"
import { Item } from "../models/items"
import { EventType, TriggerType, Action } from "../models/actions"
import { VM, VMScript } from 'vm2'
import Context from "../context"
import { ItemRelation } from "../models/itemRelations"
import { exec } from 'child_process'
const { Op, literal } = require("sequelize");
import { sequelize } from '../models'
import { QueryTypes, Transaction } from 'sequelize'
import audit, { AuditItem, ChangeType, ItemChanges, AuditItemRelation, ItemRelationChanges } from '../audit'

const util = require('util');
const awaitExec = util.promisify(exec);

import fetch from 'node-fetch'
import { URLSearchParams } from 'url'
import * as mailer from 'nodemailer'
const nodemailerNTLMAuth = require('nodemailer-ntlm-auth')
import * as http2 from 'http2'
import * as http from 'http'
import * as https from 'https'
import * as FS from 'node:fs'
import * as fs from 'fs/promises'
import * as os from 'os'
import moment from 'moment'
import KafkaJS from "kafkajs"
const archiver = require('archiver')
import * as stream from 'node:stream'
const pipe = util.promisify(stream.pipeline)
import XLSX from 'xlsx'
const extractzip = require('extract-zip')
import { HtmlValidate } from "html-validate"

import logger from '../logger'
import { LOV } from "../models/lovs"
import { Template } from "../models/templates"
import { AttrGroup, Attribute } from "../models/attributes"
import dateFormat from "dateformat"
import { FileManager } from "../media/FileManager"

import procResolvers from './processes'
import { Process } from "../models/processes"

import { ImportConfig } from '../models/importConfigs'
import { CollectionItems } from "../models/collectionItems"
import { Channel, ChannelExecution } from "../models/channels"
import { ChannelsManagerFactory } from "../channels"
import NodeCache = require("node-cache")
import { StorageFactory } from "../storage/StorageFactory"
import { Collection } from "../models/collections"
import * as uuid from "uuid"
import { executeActionOnRemoteServers } from '../models/remoteActionExecution'

export async function checkRelationAttrDisplayValue(tenantId: string, attr: Attribute, attrValue: any, language: string, channel: Channel | null, lovCache: NodeCache) {
    if (!attrValue) return attrValue

    let result
    const isMultivalue = attr.options.some((elem: any) => elem.name == 'multivalue' && elem.value == 'true')
    const items = await getItemsForRelationAttribute(tenantId, attr, Array.isArray(attrValue) ? attrValue : [attrValue])
    const displayValueOption = attr.options.find((el: any) => el.name === 'displayValue')
    if (displayValueOption?.value?.startsWith('#')) {
        const fieldName = displayValueOption.value.substr(1)
        const item: any = items[0]
        if (!item) logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
        result = item?.[fieldName]
    } else if (displayValueOption?.value) {
        const mng = ModelsManager.getInstance().getModelManager(tenantId)
        const displayAttr = mng.getAttributeByIdentifier(displayValueOption.value, true)
        const langDependent = displayAttr?.attr?.languageDependent
        const lovId = displayAttr?.attr.type === 7 && displayAttr?.attr.lov ? displayAttr.attr.lov : null
        if (isMultivalue && Array.isArray(attrValue)) {
            if (langDependent) {
                result = attrValue.map(val => {
                    const item: Item | undefined = items.find((el:any) => el.id === val)
                    if (!item) {
                        logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                        return val
                    }
                    return item.values[displayValueOption.value]?.[language] || val
                })
            } else if (displayAttr && lovId) {
                const lovIds = attrValue.map(val => {
                    const item: Item | undefined = items.find((el:any) => el.id === val)
                    if (!item) {
                        logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                        return val
                    }
                    return item.values[displayValueOption.value] || val
                })
                result = await checkLOV(channel, displayAttr.attr, lovIds, language, lovCache)
            } else {
                result = attrValue.map(val => {
                    const item: Item | undefined = items.find((el:any) => el.id === val)
                    if (!item) {
                        logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                        return val
                    }
                    return item.values[displayValueOption.value] || val
                })
            }
        } else {
            const item: Item | undefined = items[0]
            if (!item) {
                logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                return attrValue
            }
            if (langDependent) {
                result = item?.values[displayValueOption.value]?.[language] || attrValue
            } else if (displayAttr && lovId) {
                result = await checkLOV(channel, displayAttr.attr, item.values[displayValueOption.value], language, lovCache)
            } else {
                result = item?.values[displayValueOption.value] || attrValue
            }
        }
    } else {
        if (isMultivalue && Array.isArray(attrValue)) {
            result = attrValue.map(val => {
                const item: Item | undefined = items.find((el:any) => el.id === val)
                if (!item) {
                    logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                    return val
                }
                return item.name[language]
            })
        } else {
            const item: Item | undefined = items[0]
            if (!item) {
                logger.error('Failed to find item ' + attrValue + ' for relation attribute ' + attr.identifier)
                return attrValue
            } else {
                result = item.name[language]
            }
        }
    }
    return result
}

async function getItemsForRelationAttribute(tenantId: string, attr: Attribute, value: number[]) {
    if (value && value.length == 0) return []

    const isLicenceExists = ModelsManager.getInstance().getChannelTypes().find(chan => chan === 2000)
    if (!isLicenceExists) {
        throw new Error('Relation attributes licence does not exists!')
    }
    const mng = ModelsManager.getInstance().getModelManager(tenantId)

    let itemTypes: number[] = []
    if (attr && attr.valid && attr.valid.length) {
        const relations = attr.relations ? attr.relations.map((relId: number) => mng.getRelationById(relId)) : []
        attr.valid.forEach((typeId: number) => {
            for (let relIndx = 0; relIndx < relations.length; relIndx++) {
                const relation = relations[relIndx]
                const isTarget = relation.targets.find((el: number) => el === typeId)
                const isSource = relation.sources.find((el: number) => el === typeId)
                if (isTarget) {
                    itemTypes = itemTypes.concat(relation.sources)
                } else if (isSource) {
                    itemTypes = itemTypes.concat(relation.targets)
                }
            }
        })
        itemTypes = [...new Set(itemTypes)]
        let query = `select * from items where id in (:value) and "typeId" in (:itemTypes) and "deletedAt" is null`
        const activeAttributeName = attr.options.find((el: any) => el.name === 'activeAttribute')
        if (activeAttributeName && activeAttributeName.value && activeAttributeName.value.length) {
            query += ` and "values" ->> '${activeAttributeName.value}' = 'true'`
        }

        const data = await sequelize.query(
            query, {
            replacements: {
                tenant: tenantId,
                itemTypes,
                value
            },
            type: QueryTypes.SELECT
        })

        return data as Item[]
    }
    return []
}

export async function checkLOV(channel: Channel | null, attr: Attribute, attrValue: any, language: string, lovCache: NodeCache) {
    if (!attrValue) return attrValue
    let lov: LOV | undefined | null = lovCache.get(attr.lov)
    if (!lov) {
        lov = await LOV.findByPk(attr.lov)
        lovCache.set(attr.lov, lov, 180)
    }
    if (lov) {
        if (Array.isArray(attrValue)) {
            if (attrValue.length === 0) return null
            const retArr = attrValue.map(val => {
                const value = lov!.values.find((elem: any) => elem.id === val)
                if (!value) {
                    logger.error('Failed to find id ' + val + ' in lov ' + attr.lov + ' during evaluation of attribute ' + attr.identifier)
                    return val
                }
                const tst = channel && value[channel.identifier] ? value[channel.identifier][language] || value.value[language] : value.value[language]
                return tst === 'null' ? null : tst
            }).filter(elem => elem !== null)
            return retArr.length > 0 ? retArr : null
        } else {
            const value = lov.values.find((elem: any) => elem.id === attrValue)
            if (!value) {
                logger.error('Failed to find id ' + attrValue + ' in lov ' + attr.lov + ' during evaluation of attribute ' + attr.identifier)
                return value
            }
            const tst = channel && value[channel.identifier] ? value[channel.identifier][language] || value.value[language] : value.value[language]
            return tst === 'null' ? null : tst
        }
    }

    return attrValue
}

const RELATION_ATTRIBUTE_TYPE = 9

function parseItemPath(path: string): number[] {
    if (!path) return []

    return path
        .split('.')
        .map(elem => parseInt(elem, 10))
        .filter(elem => !Number.isNaN(elem))
}

function normalizeStoredItemRelations(relations: any): Record<string, string[]> {
    if (!relations || typeof relations !== 'object' || Array.isArray(relations)) return {}
    return { ...relations }
}

function areStringArraysEqual(left: string[], right: string[]) {
    if (left.length !== right.length) return false
    return left.every((value, index) => value === right[index])
}

function getStoredRelationSourcePaths(item: Item, relationId: number): number[][] {
    const relations = normalizeStoredItemRelations(item.relations)
    const rawPaths = relations[String(relationId)]
    if (!Array.isArray(rawPaths) || rawPaths.length === 0) return []

    return rawPaths
        .filter((path): path is string => typeof path === 'string')
        .map(parseItemPath)
        .filter(pathArr => pathArr.length > 0)
}

function getVisibilityCandidatePaths(attr: Attribute, item: Item): number[][] {
    if (attr.type !== RELATION_ATTRIBUTE_TYPE && Array.isArray(attr.relations) && attr.relations.length > 0) {
        const relationPaths: number[][] = []
        attr.relations.forEach(relationId => {
            if (typeof relationId !== 'number') return
            const paths = getStoredRelationSourcePaths(item, relationId)
            if (paths.length) relationPaths.push(...paths)
        })
        return relationPaths
    }

    return [parseItemPath(item.path)]
}

function isItemAttributeVisible(attr: Attribute, item: Item) {
    if (!Array.isArray(attr.valid) || !attr.valid.includes(item.typeId)) return false
    if (!Array.isArray(attr.visible) || attr.visible.length === 0) return false

    const candidatePaths = getVisibilityCandidatePaths(attr, item)
    if (!candidatePaths.length) return false

    return candidatePaths.some(pathArr => attr.visible.some((visibleId: number) => pathArr.includes(visibleId)))
}

export async function refreshItemRelationVisibilityPaths(context: Context, mng: ModelManager, targetIds: number[], relationIds: number[], transaction: Transaction | null = null) {
    const relevantRelationIds = [...new Set(relationIds.filter((relationId): relationId is number => (
        Number.isInteger(relationId) && mng.getRelationVisibilityAttrsByRelationId().has(relationId)
    )))]
    if (!targetIds.length || !relevantRelationIds.length) return

    const uniqueTargetIds = [...new Set(targetIds.filter((targetId): targetId is number => Number.isInteger(targetId)))]
    if (!uniqueTargetIds.length) return

    const uniqueRelationIds = [...new Set(relevantRelationIds)]
    const txOptions = transaction ? { transaction } : undefined

    const targetItems = await Item.applyScope(context).findAll({
        where: { id: uniqueTargetIds },
        ...txOptions,
    })
    if (!targetItems.length) return

    const itemRelations = await ItemRelation.applyScope(context).findAll({
        where: {
            targetId: uniqueTargetIds,
            relationId: uniqueRelationIds,
        },
        ...txOptions,
    })

    const sourceItemIds = [...new Set(itemRelations.map(relation => relation.itemId).filter((itemId): itemId is number => Number.isInteger(itemId)))]
    const sourceItems = sourceItemIds.length
        ? await Item.applyScope(context).findAll({
            where: { id: sourceItemIds },
            ...txOptions,
        })
        : []

    const sourcePathsByItemId = new Map<number, string>()
    sourceItems.forEach(sourceItem => {
        if (sourceItem.path) sourcePathsByItemId.set(sourceItem.id, sourceItem.path)
    })

    const relationPathsByTargetId = new Map<number, Map<number, string[]>>()
    itemRelations.forEach(relation => {
        const sourcePath = sourcePathsByItemId.get(relation.itemId)
        if (!sourcePath) return

        const targetEntry = relationPathsByTargetId.get(relation.targetId) || new Map<number, string[]>()
        const relationPaths = targetEntry.get(relation.relationId) || []
        if (!relationPaths.includes(sourcePath)) relationPaths.push(sourcePath)
        targetEntry.set(relation.relationId, relationPaths)
        relationPathsByTargetId.set(relation.targetId, targetEntry)
    })

    const relationIdsByTargetId = new Map<number, number[]>()
    uniqueTargetIds.forEach(targetId => relationIdsByTargetId.set(targetId, uniqueRelationIds))

    for (const targetItem of targetItems) {
        const nextRelations = normalizeStoredItemRelations(targetItem.relations)
        const targetRelationIds = relationIdsByTargetId.get(targetItem.id) || []
        let changed = targetItem.relations === null || targetItem.relations === undefined

        targetRelationIds.forEach(relationId => {
            const nextPaths = [...(relationPathsByTargetId.get(targetItem.id)?.get(relationId) || [])].sort()
            const key = String(relationId)
            const prevPaths = Array.isArray(nextRelations[key])
                ? nextRelations[key].filter((path): path is string => typeof path === 'string').slice().sort()
                : []

            if (nextPaths.length > 0) {
                if (!areStringArraysEqual(prevPaths, nextPaths)) {
                    nextRelations[key] = nextPaths
                    changed = true
                }
            } else if (Object.prototype.hasOwnProperty.call(nextRelations, key)) {
                delete nextRelations[key]
                changed = true
            }
        })

        if (changed) {
            targetItem.relations = nextRelations
            targetItem.changed('relations', true)
            await targetItem.save(txOptions)
        }
    }
}

export function replaceOperations(obj: any, context: Context | null) {
    let include = []
    for (const prop in obj) {
        let value = obj[prop]

        if (typeof value === 'string' && value.startsWith('###:')) {
            value = literal(value.substring(4))
        }

        if (typeof value === 'string' && value.startsWith('#DAY#')) {
            const tst = value.substring(5)
            const days = parseInt(tst)
            if (!Number.isNaN(days)) value = moment().startOf('day').add(days, 'days').utc().format()
        }

        if (typeof value === 'string' && value.startsWith('#HOUR#')) {
            const tst = value.substring(6)
            const hours = parseInt(tst)
            if (!Number.isNaN(hours)) value = moment().add(hours, 'hours').utc().format()
        }

        if (typeof value === 'string' && value.startsWith('#MIN#')) {
            const tst = value.substring(5)
            const min = parseInt(tst)
            if (!Number.isNaN(min)) value = moment().add(min, 'minutes').utc().format()
        }

        if (typeof value === 'string' && value.startsWith('#USER#') && context) {
            value = context.getCurrentUser()?.login
        }

        if (typeof value === 'string' && value.startsWith('#USER_ID#') && context) {
            value = context.getCurrentUser()?.id
        }

        if (typeof value === 'string' && value.startsWith('#USER_OPTION#') && context) {
            const tst = value.substring(13)
            if (tst && tst.length) {
                const foundOption = context.getUser()?.getOptions().find((el: any) => el.name === tst)
                if (foundOption) value = foundOption.value
            }
        }

        if (prop.startsWith('OP_')) {
            const operation = prop.substr(3)
            delete obj[prop]
            obj[Symbol.for(operation)] = value
        }

        if (prop === 'collectionId') {
            include = [{ as: "collectionItems", where: { "collectionId": value } }]
            delete obj[prop]
            fillInclude(include, context)
        }

        if (prop === 'include' && Array.isArray(value)) {
            include = value
            delete obj[prop]
            fillInclude(include, context)
        }

        if (prop === 'channels' && value === Object(value)) {
            convertChannelTimestamps(value)
        }

        if (prop !== 'include' && value === Object(value)) {
            replaceOperations(value, context)
        }
    }
    return include
}

function convertChannelTimestamps(obj: any) {
    for (const prop in obj) {
        const value = obj[prop]
        if ((prop === 'submittedAt' || prop === 'syncedAt') && value === Object(value)) {
            for (const key in value) {
                if (typeof value[key] === 'string') {
                    let resolved: number | null = null
                    if (value[key].startsWith('#DAY#')) {
                        const days = parseInt(value[key].substring(5))
                        if (!Number.isNaN(days)) resolved = moment().startOf('day').add(days, 'days').utc().valueOf()
                    } else if (value[key].startsWith('#HOUR#')) {
                        const hours = parseInt(value[key].substring(6))
                        if (!Number.isNaN(hours)) resolved = moment().add(hours, 'hours').utc().valueOf()
                    } else if (value[key].startsWith('#MIN#')) {
                        const min = parseInt(value[key].substring(5))
                        if (!Number.isNaN(min)) resolved = moment().add(min, 'minutes').utc().valueOf()
                    } else {
                        const ts = new Date(value[key]).getTime()
                        if (!isNaN(ts)) resolved = ts
                    }
                    if (resolved !== null) {
                        value[key] = resolved
                    }
                }
            }
        } else if (value === Object(value)) {
            convertChannelTimestamps(value)
        }
    }
}

function fillInclude(include: any[], context: Context | null) {
    include.forEach(elem => {
        elem.attributes = []
        if (elem.as && elem.as.endsWith('Item')) elem.model = Item
        if (elem.as && elem.as.endsWith('Relation')) elem.model = ItemRelation
        if (elem.as && elem.as.endsWith('collectionItems')) elem.model = CollectionItems

        if (elem.where && elem.model !== CollectionItems) replaceOperations(elem.where, context)

        if (elem.include && Array.isArray(elem.include)) fillInclude(elem.include, context)
    })
}

export function filterChannels(context: Context, channels: any) {
    for (const prop in channels) {
        if (!context.canViewChannel(prop)) {
            delete channels[prop]
        }
    }
}

export function filterEditChannels(context: Context, channels: any) {
    if (!channels) return
    for (const prop in channels) {
        if (!context.canEditChannel(prop)) {
            delete channels[prop]
        }
    }
}

export function checkSubmit(context: Context, channels: any) {
    if (channels) {
        for (const prop in channels) {
            if (channels[prop].status === 1) {
                channels[prop].submittedAt = Date.now()
                channels[prop].submittedBy = context.getCurrentUser()?.login
                channels[prop].message = ''
            }
            if (channels[prop].status === 2) {
                channels[prop].syncedAt = Date.now()
            }
        }
    }
}

export function filterValues(allowedAttributes: string[] | null, values: any) {
    if (allowedAttributes) {
        for (const prop in values) {
            if (!allowedAttributes.includes(prop)) {
                delete values[prop]
            }
        }
    }
}

export function filterValuesNotAllowed(notAllowedAttributes: string[] | null, values: any) {
    if (notAllowedAttributes) {
        for (const prop in values) {
            if (notAllowedAttributes.includes(prop)) {
                delete values[prop]
            }
        }
    }
}

export function processDeletedChannels(channels: any) {
    if (channels) {
        for (const key in channels) {
            if (channels[key].is_deleted) {
                delete channels[key]
            }
        }
    }
}

export function mergeValues(newValues: any, oldValues: any): any {
    if (newValues) {
        if (oldValues) {
            for (const prop in oldValues) {
                const obj = oldValues[prop]
                const newobj = newValues[prop]
                if (obj !== null && typeof obj === 'object' && typeof newobj === 'object' && !Array.isArray(newobj) && !Array.isArray(obj)) {
                    newValues[prop] = { ...oldValues[prop], ...newValues[prop] }
                }
            }
            return { ...oldValues, ...newValues }
        } else {
            return newValues
        }
    } else {
        return oldValues
    }
}

/*!
 * Find the differences between two objects and push to a new object
 * @param  {Object} obj1 The original object
 * @param  {Object} obj2 The object to compare against it
 * @return {Object}      An object of differences between the two
 */
export function diff(obj1: any, obj2: any) {
    // Make sure an object to compare is provided
    if (!obj2 || Object.prototype.toString.call(obj2) !== '[object Object]') {
        return obj1;
    }

    //
    // Variables
    //
    var diffs: any = { added: {}, changed: {}, old: {}, deleted: {} };
    var key;

    //
    // Methods
    //
    /**
     * Compare two items and push non-matches to object
     * @param  {*}      item1 The first item
     * @param  {*}      item2 The second item
     * @param  {String} key   The key in our object
     */
    var compare = function (item1: any, item2: any, key: any) {
        // Get the object type
        var type1 = Object.prototype.toString.call(item1);
        var type2 = Object.prototype.toString.call(item2);

        // If type2 is undefined it has been removed
        if (item2 === null) {
            if (item1 && type1 !== '[object Object]') {
                diffs.deleted[key] = item1;
                return;
            }
        }

        // If an object, compare recursively
        if (type1 === '[object Object]') {
            var objDiff = diff(item1, item2);
            if (Object.keys(objDiff).length > 0) {
                if (objDiff.added && Object.keys(objDiff.added).length > 0) diffs.added[key] = objDiff.added;
                if (objDiff.changed && Object.keys(objDiff.changed).length > 0) diffs.changed[key] = objDiff.changed;
                if (objDiff.old && Object.keys(objDiff.old).length > 0) diffs.old[key] = objDiff.old;
                if (objDiff.deleted && Object.keys(objDiff.deleted).length > 0) diffs.deleted[key] = objDiff.deleted;
            }
            return;
        }

        // If items are different types
        if (item1 !== undefined && item2 !== undefined && type1 !== type2) {
            diffs.changed[key] = item2;
            diffs.old[key] = item1;
            return;
        }

        if ((!Array.isArray(item1) && item1 !== item2 && item2 !== undefined) || (Array.isArray(item1) && Array.isArray(item2) && !(item1.length === item2.length && item1.every((elem: any) => item2.indexOf(elem) !== -1)))) {
            diffs.changed[key] = item2;
            diffs.old[key] = item1;
        }
    };

    //
    // Compare our objects
    //
    // Loop through the first object
    for (key in obj1) {
        if (key in obj1) {
            compare(obj1[key], obj2[key], key);
        }
    }

    // Loop through the second object and find missing items
    for (key in obj2) {
        if (key in obj2) {
            if (!(key in obj1) && obj1[key] !== obj2[key]) {
                diffs.added[key] = obj2[key] !== null ? obj2[key] : null;
            }
        }
    }

    // Return the object of differences
    return diffs
}

export function isObjectEmpty(obj: any) {
    return Object.keys(obj).length === 0;
}

export function checkValues(mng: ModelManager, values: any) {
    for (const prop in values) {
        const attr = mng.getAttributeByIdentifier(prop, true)?.attr
        if (attr && attr.pattern) {
            const regex = XRegExp(attr.pattern, 'g')
            if (attr.languageDependent) {
                for (const lang in values[prop]) {
                    const value = values[prop][lang] ? '' + values[prop][lang] : ''
                    if (value && !regex.test(value)) {
                        let str = 'Wrong value: ' + value + ' for pattern: ' + attr.pattern + ', for attribute: ' + attr.identifier
                        if (attr.errorMessage) {
                            for (const prop in attr.errorMessage) {
                                if (attr.errorMessage[prop]) {
                                    str = attr.identifier + ' - ' + attr.errorMessage[prop]
                                    break
                                }
                            }
                        }
                        throw new Error(str)
                    }
                }
            } else {
                const value = values[prop] ? '' + values[prop] : ''
                if (value && !regex.test(value)) {
                    let str = 'Wrong value: ' + value + ' for pattern: ' + attr.pattern + ', for attribute: ' + attr.identifier
                    if (attr.errorMessage) {
                        for (const prop in attr.errorMessage) {
                            if (attr.errorMessage[prop]) {
                                str = attr.identifier + ' - ' + attr.errorMessage[prop]
                                break
                            }
                        }
                    }
                    throw new Error(str)
                }
            }
        } else if (attr && attr.type === 3) { // Integer
            if (attr.languageDependent) {
                for (const lang in values[prop]) {
                    const value = values[prop][lang]
                    checkInteger(attr, value)
                }
            } else {
                const value = values[prop]
                checkInteger(attr, value)
            }
        }
    }
}

export async function convertLanguageDependent(attr: Attribute, lang : string){
    const sql = `update items set values = values || cast(concat('{"${attr.identifier}":{"${lang}":', to_json(values ->> '${attr.identifier}') ,'}}') as jsonb)  where values ->> '${attr.identifier}' is not null`
    logger.debug(`convertLanguageDependent: ${attr.identifier} -> ${lang}: ${sql}`)
    const res = await sequelize.query(sql);
    logger.info(`convertLanguageDependent result: ${JSON.stringify(res)}`)
}

export async function updateItemRelationAttributes(context: Context, mng: ModelManager, itemRelation: ItemRelation, del: Boolean, transaction: Transaction, skipActions: Boolean = false) {
    const isLicenceExists = ModelsManager.getInstance().getChannelTypes().find(chanType => chanType === 2000)
    if (!isLicenceExists) {
        return
    }

    const attrs = mng.getRelationAttributes()
    const attrsFiltered = attrs.filter(attr => attr.relations.some((el: number) => el === itemRelation.relationId))

    const item = await Item.applyScope(context).findByPk(itemRelation.itemId, { transaction })
    const targetItem = await Item.applyScope(context).findByPk(itemRelation.targetId, { transaction })

    if (!item) {
        throw new Error(`Can not find item with id ${itemRelation.itemId}`)
    }

    if (!targetItem) {
        throw new Error(`Can not find item with id ${itemRelation.targetId}`)
    }

    const itemPathArr = item.path.split('.').map(elem => parseInt(elem))
    const newValues:any = {}
    for (let i = 0; i < attrsFiltered.length; i++) {
        const attr = attrsFiltered[i]
        const activeAttributeName = attr.options.find((el: any) => el.name === 'activeAttribute')
        if (attr.valid[0] && attr.valid.includes(item.typeId)) {
            if (activeAttributeName && activeAttributeName.value && activeAttributeName.value.length && !del) {
                if (targetItem.values[activeAttributeName.value] !== true) {
                    throw new Error(`Can not set value ${targetItem.id} for relation attribute ${attr.identifier}. Please check activeAttribute option.`)
                }
            }
            if (itemPathArr.some(r => attr.visible.indexOf(r) !== -1)) {
                let currentAttrValue = item.values[attr.identifier]
                if (attr.options.some((elem: any) => elem.name === 'multivalue' && elem.value === 'true')) {
                    if (!Array.isArray(currentAttrValue)) {
                        currentAttrValue = []
                    }
                    const idx = currentAttrValue.findIndex((el: any) => parseInt(el) == targetItem.id)
                    if (idx === -1 && !del) {
                        currentAttrValue.push(targetItem.id)
                    } else if (idx !== -1 && del) {
                        currentAttrValue.splice(idx, 1)
                    }
                    newValues[attr.identifier] = currentAttrValue
                } else {
                    newValues[attr.identifier] = !del ? targetItem.id : null
                }
            }
        }
    }
    if (Object.getOwnPropertyNames(newValues).length > 0) {
        let itemDiff: AuditItem | null = null
        if (!skipActions) {
            const actionResponse = await processItemActions(context, EventType.BeforeUpdate, item, item.parentIdentifier, item.name, newValues, item.channels, false, false, true, transaction)
            if (!actionResponse.some((resp) => resp.result === 'cancelSave')) {
                if (!del && audit.auditEnabled()) itemDiff = diff({ values: item.values }, { values: newValues || item.values })
                item.values = mergeValues(newValues, item.values)
                item.changed('values', true)
                await item.save({ transaction })
                // await processItemActions(context, EventType.AfterUpdate, item, item.parentIdentifier, item.name, item.values, item.channels, false, false, true, transaction)
            }
        } else {
            if (!del && audit.auditEnabled()) itemDiff = diff({ values: item.values }, { values: newValues || item.values })
            item.values = mergeValues(newValues, item.values)
            item.changed('values', true)
            await item.save({ transaction })
        }

        if (!del && audit.auditEnabled() && itemDiff) {
            if (!isObjectEmpty(itemDiff!.added) || !isObjectEmpty(itemDiff!.changed) || !isObjectEmpty(itemDiff!.deleted)) audit.auditItem(ChangeType.UPDATE, item.id, item.identifier, itemDiff!, context.getCurrentUser()!.login, item.updatedAt)
        }
    }

    // we don't update target item if source and targets have the same types
    if (item.typeId !== targetItem.typeId) {
        const targetPathArr = targetItem.path.split('.').map(elem => parseInt(elem))
        const newTargetValues:any = {}
        for (let i = 0; i < attrsFiltered.length; i++) {
            const attr = attrsFiltered[i]
            const activeAttributeName = attr.options.find((el: any) => el.name === 'activeAttribute')
            if (attr.valid[0] && attr.valid.includes(targetItem.typeId)) {
                if (activeAttributeName && activeAttributeName.value && activeAttributeName.value.length && !del) {
                    if (item.values[activeAttributeName.value] !== true) {
                        throw new Error(`Can not set value ${item.id} for relation attribute ${attr.identifier}. Please check activeAttribute option.`)
                    }
                }
                if (targetPathArr.some(r => attr.visible.indexOf(r) !== -1)) {
                    let currentAttrValue = targetItem.values[attr.identifier]
                    if (attr.options.some((elem: any) => elem.name === 'multivalue' && elem.value === 'true')) {
                        if (!Array.isArray(currentAttrValue)) {
                            currentAttrValue = []
                        }
                        const idx = currentAttrValue.findIndex((el: any) => parseInt(el) == item.id)
                        if (idx === -1 && !del) {
                            currentAttrValue.push(item.id)
                        } else if (idx !== -1 && del) {
                            currentAttrValue.splice(idx, 1)
                        }
                        newTargetValues[attr.identifier] = currentAttrValue
                    } else {
                        newTargetValues[attr.identifier] = !del ? item.id : null
                    }
                    targetItem.changed('values', true)
                }
            }
        }
        if (Object.getOwnPropertyNames(newTargetValues).length > 0) {
            let itemDiff: AuditItem | null = null
            if (!skipActions) {
                const actionResponse = await processItemActions(context, EventType.BeforeUpdate, targetItem, targetItem.parentIdentifier, targetItem.name, newTargetValues, targetItem.channels, false, false, true, transaction)
                if (!actionResponse.some((resp) => resp.result === 'cancelSave')) {
                    if (!del && audit.auditEnabled()) itemDiff = diff({ values: targetItem.values }, { values: newTargetValues || targetItem.values })
                    targetItem.values = mergeValues(newTargetValues, targetItem.values)
                    targetItem.changed('values', true)
                    await targetItem.save({ transaction })
                    // await processItemActions(context, EventType.AfterUpdate, targetItem, targetItem.parentIdentifier, targetItem.name, targetItem.values, targetItem.channels, false, false, true, transaction)
                }
            } else {
                if (!del && audit.auditEnabled()) itemDiff = diff({ values: targetItem.values }, { values: newTargetValues || targetItem.values })
                targetItem.values = mergeValues(newTargetValues, targetItem.values)
                targetItem.changed('values', true)
                await targetItem.save({ transaction })
            }
            if (!del && audit.auditEnabled() && itemDiff) {
                if (!isObjectEmpty(itemDiff!.added) || !isObjectEmpty(itemDiff!.changed) || !isObjectEmpty(itemDiff!.deleted)) audit.auditItem(ChangeType.UPDATE, targetItem.id, targetItem.identifier, itemDiff!, context.getCurrentUser()!.login, targetItem.updatedAt)
            }
        }
    }
}

export async function checkRelationAttributes(context: Context, mng: ModelManager, item: Item, values: any, transaction: Transaction | null, skipActions: Boolean = false) {
    const isLicenceExists = ModelsManager.getInstance().getChannelTypes().find(chanType => chanType === 2000)
    if (!isLicenceExists) {
        return []
    }

    const utils = new ActionUtils(context)

    // all the attributes with relation type
    const itemRelationAttributes: Attribute[] = []

    // all the items ids from relation attributes
    let relatedItemsIds: number[] = []

    for (const prop in values) {
        const attr = mng.getRelationAttributes().find(el => (el.identifier === prop))
        if (attr) {
            itemRelationAttributes.push(attr)
            if (values[prop] && Array.isArray(values[prop])) {
                for (const val of values[prop]) {
                    const tst = parseInt(val)
                    if (isNaN(tst)) throw new Error(`Wrong value for item: ${item.identifier} for relation attribute: ${prop} => ${JSON.stringify(val)} from ${JSON.stringify(values[prop])}`)
                    relatedItemsIds.push(tst)
                }
            } else if (values[prop]) {
                const tst = parseInt(values[prop])
                if (isNaN(tst)) throw new Error(`Wrong value for item: ${item.identifier} for relation attribute: ${prop} => ${JSON.stringify(values[prop])}`)
                relatedItemsIds.push(tst)
            }
        }
    }

    // all posible relation types for attributes
    let itemRelationsTypes: number[] = []
    for (let i = 0; i < itemRelationAttributes.length; i++) {
        itemRelationsTypes = itemRelationAttributes[i].relations ? itemRelationsTypes.concat(itemRelationAttributes[i].relations) : itemRelationsTypes
    }
    const itemRelationsTypesUnique = itemRelationsTypes.filter((item, pos) => itemRelationsTypes.indexOf(item) === pos).map((relId: number) => mng.getRelationById(relId))

    // all relations for item with allowed types
    let existedItemRelations: ItemRelation[] = []
    if (itemRelationsTypesUnique.length) {
        existedItemRelations = await ItemRelation.applyScope(context).findAll({
            where: {
                relationIdentifier: itemRelationsTypesUnique.map((rel: any) => rel.identifier),
                [Op.or]: [{ itemId: item.id }, { targetId: item.id }]
            },
            transaction
            //include: [{model: Item, as: 'sourceItem'}, {model: Item, as: 'targetItem'}]
        },)
    }

    // all the items from values
    let sourceAndTargetItemTypes: number[] = []
    for (let i = 0; i < itemRelationsTypesUnique.length; i++) {
        if (itemRelationsTypesUnique[i]?.sources) {
            sourceAndTargetItemTypes = sourceAndTargetItemTypes.concat(itemRelationsTypesUnique[i]?.sources)
        }
        if (itemRelationsTypesUnique[i]?.targets) {
            sourceAndTargetItemTypes = sourceAndTargetItemTypes.concat(itemRelationsTypesUnique[i]?.targets)
        }
    }
    const sourceAndTargetItemTypesUnique = sourceAndTargetItemTypes.filter((item, pos) => sourceAndTargetItemTypes.indexOf(item) === pos)

    let relatedItems: Item[] = []
    if (relatedItemsIds.length) {
        relatedItems = await Item.applyScope(context).findAll({
            where: {
                id: relatedItemsIds,
                typeId: sourceAndTargetItemTypesUnique
            },
            transaction
        })
    }

    let changed = false
    const relations2Create = []
    for (const prop in values) {
        const attr = mng.getRelationAttributes().find(el => (el.identifier === prop))
        if (attr) {
            // possible rel types for current attribute
            const relations = attr.relations ? attr.relations.map((relId: number) => mng.getRelationById(relId)) : []
            for (let relIndx = 0; relIndx < relations.length; relIndx++) {
                const relation = relations[relIndx]
                const isSource = relation.sources.find((el: number) => el === item.typeId)

                const existedItemRelationsForAttribute = existedItemRelations.filter(rel => rel.relationIdentifier === relation.identifier && (isSource ? rel.itemId === item.id : rel.targetId === item.id))

                // existedItemRelationsForAttribute  - existed relations for attr 
                // valsArray - incoming data for attr
                let valsArray: any[] = []
                if (!Array.isArray(values[prop])) {
                    valsArray.push(parseInt(values[prop]))
                } else {
                    valsArray = values[prop].map((el: string) => parseInt(el))
                }

                // remove relations not existed in incoming array
                const existedItemRelationsForAttribute2Delete = existedItemRelationsForAttribute.filter(value => !valsArray.includes(isSource ? value.targetId : value.itemId))
                for (let i = 0; i < existedItemRelationsForAttribute2Delete.length; i++) {
                    await utils.removeItemRelation(existedItemRelationsForAttribute2Delete[i].id.toString(), transaction, true)
                    changed = true
                    const idx = existedItemRelations.findIndex(el => el.id === existedItemRelationsForAttribute2Delete[i].id)
                    if (idx !== -1) {
                        existedItemRelations.splice(idx, 1)
                    }
                }

                const activeAttributeName = attr.options.find((el: any) => el.name === 'activeAttribute')
                for (let valIndex = 0; valIndex < valsArray.length; valIndex++) {
                    const val = valsArray[valIndex]
                    if (val) {
                        const find = existedItemRelationsForAttribute.find(rel => (isSource ? rel.targetId === val : rel.itemId === val))
                        if (!find) {
                            const relatedItem = isSource ? relatedItems.find((relItem: any) => (relItem.id === val && relation.targets.some((id: number) => (id === relItem.typeId)))) : relatedItems.find((relItem: any) => (relItem.id === val && relation.sources.some((id: number) => (id === relItem.typeId))))
                            if (relatedItem) {
                                if (activeAttributeName && activeAttributeName.value && activeAttributeName.value.length) {
                                    if (relatedItem.values[activeAttributeName.value] !== true) {
                                        throw new Error(`Can not set value ${val} for relation attribute ${attr.identifier}. Please check activeAttribute option.`)
                                    }
                                }
                                relations2Create.push({
                                    relationIdentifier: relation.identifier,
                                    identifier: isSource ? `${item.identifier}_${relation.identifier}_${relatedItem.identifier}` : `${relatedItem.identifier}_${relation.identifier}_${item.identifier}`,
                                    itemIdentifier: isSource ? item.identifier : relatedItem.identifier,
                                    targetIdentifier: isSource ? relatedItem.identifier : item.identifier,
                                    values: {},
                                    skipActions,
                                    newItemValues: values
                                })
                            } else {
                                logger.error(`Failed to find item with id: ${val} from attribute: ${attr.identifier}`)
                                if (!Array.isArray(values[prop])) {
                                    values[prop] = null
                                    item.values[prop] = null
                                } else {
                                    values[prop] = values[prop].filter((elem:any) => elem != val)
                                    if (item.values[prop] && Array.isArray(item.values[prop])) item.values[prop] = item.values[prop].filter((elem:any) => elem != val)
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    return relations2Create
}

export async function createRelationsForItemRelAttributes(context: Context, arr: any, transaction: Transaction | null) {
    const utils = new ActionUtils(context)
    for (let i = 0; i < arr.length; i++) {
        await utils.createItemRelation(arr[i].relationIdentifier, arr[i].identifier, arr[i].itemIdentifier, arr[i].targetIdentifier, arr[i].values, arr[i].skipActions, transaction, true)
    }
}

function checkInteger(attr: Attribute, value: any) {
    if (!value) return
    if (typeof value === 'string') {
        if (value.includes('.')) {
            throw new Error(value + ' is not an Integer for attribute with identifier: ' + attr.identifier)
        } else {
            const tst = parseInt(value)
            if (!(/^[-+]?(\d+|Infinity)$/.test(value))) {
                throw new Error(value + ' is not an Integer for attribute with identifier: ' + attr.identifier)
            }
        }
    } else {
        if (!Number.isInteger(value)) {
            throw new Error(value + ' is not an Integer for attribute with identifier: ' + attr.identifier)
        }
    }
}

export async function processItemActions(context: Context, event: EventType, item: Item, newParent: string, newName: string, newValues: any, newChannels: any, isImport: boolean, isFileUpload: boolean, fromRelationAttribute = false, transaction: Transaction | null = null, data: any = null) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const pathArr = item.path.split('.').map((elem: string) => parseInt(elem))
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.Item &&
                parseInt(trigger.event) === event &&
                item.typeId === parseInt(trigger.itemType) &&
                pathArr.includes(parseInt(trigger.itemFrom))
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        fileUpload: isFileUpload,
        fromRelationAttribute: fromRelationAttribute,
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        item: makeItemProxy(item, EventType[event], context, transaction),
        values: newValues,
        channels: newChannels,
        name: newName,
        transaction,
        parent: newParent,
        data: data,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy, transaction),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy, transaction),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

/* export async function processImportConfigActions(context: Context, event: EventType, importConfig: ImportConfig, rowData: string) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]
            const result = parseInt(trigger.type) === TriggerType.ImportConfig && 
                parseInt(trigger.event) === event && 
                importConfig.identifier === trigger.mappingIdentifier
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, { Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        importConfig,
        rowData,
        models: { 
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            process: Process.applyScope(context),
            Item,
            ItemRelation
        } 
    })
} */

export async function processItemButtonActions(context: Context, buttonText: string, item: Item, data: string) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const pathArr = item.path.split('.').map((elem: string) => parseInt(elem))
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = (parseInt(trigger.type) === TriggerType.Button || parseInt(trigger.type) === TriggerType.CatalogButton) &&
                trigger.itemButton === buttonText &&
                item.typeId === parseInt(trigger.itemType) &&
                pathArr.includes(parseInt(trigger.itemFrom))
            if (result) return true
        }
        return false
    })

    return await processItemButtonActions2(context, actions, item, data, buttonText)
}

export async function processItemButtonActions2(context: Context, actions: Action[], item: Item | null, data: string, buttonText: string, where: any = null, headers: string = '') {
    let search: any
    if (where) {
        const whereObj = JSON.parse(where)
        const include = replaceOperations(whereObj, context)
        search = { where: whereObj }
        if (include && include.length > 0) search.include = include
    }

    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const valuesCopy = item ? { ...item.values } : {}
    const channelsCopy = item ? { ...item.channels } : {}
    const nameCopy = item ? { ...item.name } : {}
    const ret = await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: 'Button:' + buttonText,
        data: data,
        where: search,
        whereAsString: where,
        headersAsString: headers,
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        llmUtils: new llmUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        buttonText: buttonText,
        item: item ? makeItemProxy(item, 'Button:' + buttonText, context) : null, values: valuesCopy, channels: channelsCopy, name: nameCopy,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
    return { channels: channelsCopy, values: valuesCopy, result: ret[0] }
}

export async function processTableButtonActions(context: Context, buttonText: string, item: Item | null, where: any, headers: string, data: string) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const pathArr = item ? item.path.split('.').map((elem: string) => parseInt(elem)) : null
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = (parseInt(trigger.type) === TriggerType.TableButton || parseInt(trigger.type) === TriggerType.CatalogTableButton) &&
                trigger.itemButton === buttonText &&
                ((!trigger.itemType && !trigger.itemFrom) ||
                    (item && item.typeId === parseInt(trigger.itemType) && pathArr!.includes(parseInt(trigger.itemFrom))))
            if (result) return true
        }
        return false
    })

    return await processItemButtonActions2(context, actions, item, data, buttonText, where, headers)
}

export async function processBulkUpdateChannelsActions(context: Context, event: EventType, channels: any, status: number, where: any) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions: Action[] = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.event) === event
            if (result) return true
        }
        return false
    })

    const channelsCopy = channels ? channels : []
    const whereCopy = where ? where : {}
    const ret = await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        where: where,
        channels: channels,
        status: status,
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
    const tst = ret.find(elem => elem.newWhere !== undefined && elem.newWhere !== null)
    return { newChannels: channelsCopy, newWhere: tst?.newWhere || whereCopy, result: ret }
}

export async function testAction(context: Context, action: Action, item: Item) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const values = { ...item.values }
    const channels = { ...item.channels }
    let log = ''
    const nameCopy = { ...item.name }
    const ret = await processActionsWithLog(mng, [action], {
        setTimeout: setTimeout,
        Op: Op,
        event: 'Test',
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, XLSX, FS, pipe, stream, archiver, extractzip, HtmlValidate, uuid },
        item: makeItemProxy(item, 'Test', context), values: values, channels: channels, name: nameCopy,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    },
        {
            log: ((...args: any) => { log += '' + args + '\n' }),
            error: ((...args: any) => { log += '[ERROR] ' + args + '\n' }),
        }
    )
    return { values, log, ...ret[0] }
}

export async function processAttrGroupActions(context: Context, event: EventType, grp: AttrGroup, isImport: boolean) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.AttrGroup && parseInt(trigger.event) === event
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        group: grp,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

export async function processAttributeActions(context: Context, event: EventType, attr: Attribute, isImport: boolean, changes: any = null) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.Attribute && parseInt(trigger.event) === event
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        attribute: attr,
        changes: changes,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),            
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

export async function processLOVActions(context: Context, event: EventType, lov: LOV, isImport: boolean, changes: any = null) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.LOV && parseInt(trigger.event) === event
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        lov: lov,
        changes: changes,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

export async function processImportActions(context: Context, event: EventType, process: Process, importConfig: ImportConfig, filepath: any) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions: Action[] = []

    if (event === EventType.ImportBeforeStart && importConfig.config.beforeStartAction) {
        const identifier = importConfig.identifier + event
        const action = Action.build({ identifier: identifier, code: importConfig.config.beforeStartAction, order: 0 })
        actions.push(action)
    }
    if (event === EventType.ImportAfterEnd && importConfig.config.afterEndAction) {
        const identifier = importConfig.identifier + event
        const action = Action.build({ identifier: identifier, code: importConfig.config.afterEndAction, order: 0 })
        actions.push(action)
    }

    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        process: process,
        importConfig: importConfig,
        filepath: filepath,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

export async function processCollectionElemActions(context: Context, event: EventType, collection: Collection, itemIds: [number], isImport: boolean) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.CollectionElement && parseInt(trigger.event) === event
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        collection: collection,
        itemIds: itemIds,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}


async function processActions(mng: ModelManager, actions: Action[], sandbox: any) {
    const cons = {
        log: ((...args: any) => { logger.info('ACTION: ' + args) }),
        error: ((...args: any) => { logger.error('ACTION: ' + args) })
    }
    return await processActionsWithLog(mng, actions, sandbox, cons)
}

async function processActionsWithLog(mng: ModelManager, actions: Action[], sandbox: any, console: any):
    Promise<{ identifier: string, compileError?: string, message?: string, error?: string, data?: any, result?: any, newWhere?: any }[]> {
    const retArr = []
    if (actions.length > 0) {
        const vm = new VM({
            timeout: 3000,
            sandbox: sandbox
        })
        vm.setGlobals({ console: console })
        actions.sort((a, b) => a.order - b.order)
        for (let i = 0; i < actions.length; i++) {
            const action = actions[i]
            const startTS = Date.now()
            logger.debug(`Starting action ${action.identifier} at ${startTS}`)
            let script: VMScript | { compileError: boolean, error: string } | undefined = mng.getActionsCache()[action.identifier]
            if (script instanceof VMScript || script === undefined) {
                if (script === undefined) {
                    const code = `
                    async () => {
                        ` + action.code + `
                    }
                    `
                    script = new VMScript(code)
                    try {
                        script.compile()
                    } catch (err: any) {
                        logger.error(`Failed to compile script for action ${action.identifier}, error: "${err.message}"`);
                        retArr.push({ identifier: action.identifier, compileError: err.message })
                        script = { compileError: true, error: err.message }
                    }
                    mng.getActionsCache()[action.identifier] = script
                }
                if (script instanceof VMScript) {
                    const funct = vm.run(<VMScript>script)
                    try {
                        const ret = await funct()
                        if (ret) {
                            if (typeof ret === 'object') {
                                retArr.push({ identifier: action.identifier, message: ret.message, error: ret.error, data: ret.data, result: ret.result, newWhere: ret.newWhere })
                            } else {
                                retArr.push({ identifier: action.identifier, message: '' + ret })
                            }
                        } else {
                            retArr.push({ identifier: action.identifier })
                        }
                    } catch (err) {
                        logger.error('Failed to run action: ' + action.identifier);
                        throw err
                    }
                } else {
                    retArr.push({ identifier: action.identifier, compileError: script.error })
                }
            } else {
                retArr.push({ identifier: action.identifier, compileError: script.error })
            }
            const finishTS = Date.now()
            logger.debug(`Finished action ${action.identifier} at ${finishTS}, duration is ${finishTS - startTS}`)
        }
    }
    return retArr
}

function makeModelProxy(model: any, itemProxy: any, transaction: Transaction | null = null) {
    return new Proxy(model, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'findOne') {
                return async (...args: any) => {
                    if (transaction) args[0].transaction =  transaction
                    const tst = await target[property].apply(target, args)
                    return tst ? itemProxy(tst, null, transaction) : undefined
                }
            } else if ((<string>property) == 'create') {
                return async (...args: any) => {
                    if (transaction) args.push({ transaction })
                    return itemProxy(await target[property].apply(target, args), null, transaction)
                }
            } else if ((<string>property) == 'update') {
                return async (...args: any) => {
                    if (transaction) args.push({ transaction })
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    if (transaction) args.push({ transaction })
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'count') {
                return async (...args: any) => {
                    if (transaction) args[0].transaction =  transaction
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'findAll') {
                return async (...args: any) => {
                    if (transaction) args[0].transaction =  transaction
                    const arr = await target[property].apply(target, args)
                    return arr.map((elem: any) => itemProxy(elem, null, transaction))
                }
            } else {
                return null
            }
        }
    })
}

export function safeClone(value: any, seen: any = new WeakMap()): any {
    if (value === null || typeof value !== 'object') {
        if (typeof value === 'function' || typeof value === 'symbol') {
            return undefined
        }
        return value
    }

    if (seen.has(value)) {
        return seen.get(value)
    }

    if (value instanceof Date) {
        return new Date(value.getTime())
    }

    if (value instanceof RegExp) {
        return new RegExp(value.source, value.flags)
    }

    if (ArrayBuffer.isView(value)) {
        const Ctor: any = (value as any).constructor
        const copy = new Ctor(value as any)
        seen.set(value, copy)
        return copy
    }

    if (value instanceof Map) {
        const copy = new Map()
        seen.set(value, copy)
        for (const [k, v] of value) copy.set(safeClone(k, seen), safeClone(v, seen))
        return copy
    }

    if (value instanceof Set) {
        const copy = new Set()
        seen.set(value, copy)
        for (const v of value) copy.add(safeClone(v, seen))
        return copy
    }

    if (typeof value.get === 'function') {
        try {
            return safeClone(value.get({ plain: true }), seen)
        } catch {
            // fall through
        }
    }

    if (Array.isArray(value)) {
        const copy: any[] = []
        seen.set(value, copy)
        for (let i = 0; i < value.length; i++) {
            copy[i] = safeClone(value[i], seen)
        }
        return copy
    }

    const copy: any = {}
    seen.set(value, copy)

    const keys = Reflect.ownKeys(value)
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i]
        if (typeof key === 'symbol') continue

        let v: any
        try {
            v = value[key]
        } catch {
            continue
        }

        if (typeof v === 'function') continue
        if (v === undefined) continue

        copy[key] = safeClone(v, seen)
    }

    return copy
}

function makeItemProxy(item: any, event: string, context: Context, transaction: Transaction | null = null): Item {
    if (util.types.isProxy(item)) return item

    let oldValues:any
    let oldChannels:any
    if (audit.auditEnabled() && (event === 'AfterCreate' || event === 'AfterUpdate')) {
        const rawItem = item.get({ plain: true })
        oldValues = safeClone(rawItem.values)
        oldChannels = safeClone(rawItem.channels)
    }

    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                if (event === 'BeforeCreate') throw new Error('It is forbidden to call method save() during BeforeCreate')

                return async (...args: any) => {
                    if (audit.auditEnabled() && (event === 'AfterCreate' || event === 'AfterUpdate')) {
                        const itemDiff: AuditItem = diff({ values: oldValues, channels: oldChannels }, { values: target.values, channels: target.channels })

                        if (itemDiff && (!isObjectEmpty(itemDiff!.added) || !isObjectEmpty(itemDiff!.changed) || !isObjectEmpty(itemDiff!.deleted))) audit.auditItem(ChangeType.UPDATE, target.id, target.identifier, itemDiff!, context.getCurrentUser()!.login, target.updatedAt)
                    }

                    if (transaction) args.push({ transaction })
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    if (transaction) {
                        args.push({ transaction })
                        target.save({ transaction })
                    } else {
                        target.save()
                    }
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return (...args: any) => {
                    return target[property].apply(target, args)
                }
            } else if ((<string>property) == 'id') {
                return target[property]
            } else if ((<string>property) == 'tenantId') {
                return target[property]
            } else if ((<string>property) == 'identifier') {
                return target[property]
            } else if ((<string>property) == 'path') {
                return target[property]
            } else if ((<string>property) == 'typeId') {
                return target[property]
            } else if ((<string>property) == 'typeIdentifier') {
                return target[property]
            } else if ((<string>property) == 'parentIdentifier') {
                return target[property]
            } else if ((<string>property) == 'name') {
                return target[property]
            } else if ((<string>property) == 'values') {
                return target[property]
            } else if ((<string>property) == 'channels') {
                return target[property]
            } else if ((<string>property) == 'relations') {
                return target[property]
            } else if ((<string>property) == 'fileOrigName') {
                return target[property]
            } else if ((<string>property) == 'storagePath') {
                return target[property]
            } else if ((<string>property) == 'mimeType') {
                return target[property]
            } else if ((<string>property) == 'createdBy') {
                return target[property]
            } else if ((<string>property) == 'updatedBy') {
                return target[property]
            } else if ((<string>property) == 'createdAt') {
                return target[property]
            } else if ((<string>property) == 'updatedAt') {
                return target[property]
            }
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'path' ||
                prop === 'typeId' ||
                prop === 'typeIdentifier' ||
                prop === 'parentIdentifier' ||
                prop === 'name' ||
                prop === 'values' ||
                prop === 'channels' ||
                prop === 'relations' ||
                prop === 'storagePath' ||
                prop === 'fileOrigName' ||
                prop === 'mimeType' ||
                prop === 'updatedBy'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}
export async function processItemRelationActions(context: Context, event: EventType, itemRelation: ItemRelation, changes: any, newValues: any, isImport: boolean, fromRelationAttribute: boolean, transaction: Transaction | null = null) {
    const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
    const actions = mng.getActions().filter(action => {
        for (let i = 0; i < action.triggers.length; i++) {
            const trigger = action.triggers[i]

            const result = parseInt(trigger.type) === TriggerType.ItemRelation &&
                parseInt(trigger.event) === event &&
                itemRelation.relationId === parseInt(trigger.relation)
            if (result) return true
        }
        return false
    })
    return await processActions(mng, actions, {
        setTimeout: setTimeout,
        Op: Op,
        event: EventType[event],
        user: context.getCurrentUser()?.login,
        roles: context.getUser()?.getRoles(),
        utils: new ActionUtils(context),
        system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
        isImport: isImport,
        transaction,
        fromRelationAttribute: fromRelationAttribute,
        itemRelation: makeItemRelationProxy(itemRelation, EventType[event], context, transaction), values: newValues, changes: changes,
        models: {
            item: makeModelProxy(Item.applyScope(context), makeItemProxy, transaction),
            itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy, transaction),
            lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
            template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
            channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
            collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
            literal: sequelize.literal,
            process: Process.applyScope(context),
            Item,
            ItemRelation
        }
    })
}

function makeItemRelationProxy(item: any, event: string | '', context: Context, transaction: Transaction | null = null) {
    if (util.types.isProxy(item)) return item

    let oldValues:any
    if (audit.auditEnabled() && (event === 'AfterCreate' || event === 'AfterUpdate')) {
        const rawItem = item.get({ plain: true })
        oldValues = safeClone(rawItem.values)
    }
   
    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                return async (...args: any) => {
                    if (audit.auditEnabled() && (event === 'AfterCreate' || event === 'AfterUpdate')) {
                        const relDiff: AuditItemRelation = diff({ values: oldValues}, { values: target.values })

                        if (relDiff && (!isObjectEmpty(relDiff!.added) || !isObjectEmpty(relDiff!.changed) || !isObjectEmpty(relDiff!.deleted))) audit.auditItemRelation(ChangeType.UPDATE, target.id, target.identifier, relDiff!, context.getCurrentUser()!.login, target.updatedAt)
                    }

                    if (transaction) args.push({ transaction })
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    if (transaction) {
                        args.push({ transaction })
                        target.save({ transaction })
                    } else {
                        target.save()
                    }
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return (...args: any) => {
                    return target[property].apply(target, args)
                }
            } else if ((<string>property) == 'id') {
                return target[property]
            } else if ((<string>property) == 'tenantId') {
                return target[property]
            } else if ((<string>property) == 'identifier') {
                return target[property]
            } else if ((<string>property) == 'relationId') {
                return target[property]
            } else if ((<string>property) == 'relationIdentifier') {
                return target[property]
            } else if ((<string>property) == 'itemId') {
                return target[property]
            } else if ((<string>property) == 'itemIdentifier') {
                return target[property]
            } else if ((<string>property) == 'targetId') {
                return target[property]
            } else if ((<string>property) == 'targetIdentifier') {
                return target[property]
            } else if ((<string>property) == 'values') {
                return target[property]
            } else if ((<string>property) == 'createdBy') {
                return target[property]
            } else if ((<string>property) == 'updatedBy') {
                return target[property]
            } else if ((<string>property) == 'createdAt') {
                return target[property]
            } else if ((<string>property) == 'updatedAt') {
                return target[property]
            }
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'relationId' ||
                prop === 'relationIdentifier' ||
                prop === 'itemId' ||
                prop === 'itemIdentifier' ||
                prop === 'targetId' ||
                prop === 'targetIdentifier' ||
                prop === 'values' ||
                prop === 'updatedBy'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}

function makeLOVProxy(item: any) {
    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    target.save()
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'id') {
                return target[property]
            } else if ((<string>property) == 'tenantId') {
                return target[property]
            } else if ((<string>property) == 'identifier') {
                return target[property]
            } else if ((<string>property) == 'name') {
                return target[property]
            } else if ((<string>property) == 'values') {
                return target[property]
            } else if ((<string>property) == 'createdBy') {
                return target[property]
            } else if ((<string>property) == 'updatedBy') {
                return target[property]
            } else if ((<string>property) == 'createdAt') {
                return target[property]
            } else if ((<string>property) == 'updatedAt') {
                return target[property]
            }
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'name' ||
                prop === 'values' ||
                prop === 'updatedBy'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}

function makeTemplateProxy(item: any) {
    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    target.save()
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'id') {
                return target[property]
            } else if ((<string>property) == 'tenantId') {
                return target[property]
            } else if ((<string>property) == 'identifier') {
                return target[property]
            } else if ((<string>property) == 'name') {
                return target[property]
            } else if ((<string>property) == 'template') {
                return target[property]
            } else if ((<string>property) == 'templateRichtext') {
                return target[property]
            } else if ((<string>property) == 'order') {
                return target[property]
            } else if ((<string>property) == 'valid') {
                return target[property]
            } else if ((<string>property) == 'visible') {
                return target[property]
            } else if ((<string>property) == 'options') {
                return target[property]
            } else if ((<string>property) == 'createdBy') {
                return target[property]
            } else if ((<string>property) == 'updatedBy') {
                return target[property]
            } else if ((<string>property) == 'createdAt') {
                return target[property]
            } else if ((<string>property) == 'updatedAt') {
                return target[property]
            }
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'name' ||
                prop === 'values' ||
                prop === 'updatedBy'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}

function makeChannelProxy(item: any) {
    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    target.save()
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'id') {
                return target[property]
            } else if ((<string>property) == 'tenantId') {
                return target[property]
            } else if ((<string>property) == 'identifier') {
                return target[property]
            } else if ((<string>property) == 'name') {
                return target[property]
            } else if ((<string>property) == 'active') {
                return target[property]
            } else if ((<string>property) == 'type') {
                return target[property]
            } else if ((<string>property) == 'valid') {
                return target[property]
            } else if ((<string>property) == 'visible') {
                return target[property]
            } else if ((<string>property) == 'config') {
                return target[property]
            } else if ((<string>property) == 'mappings') {
                return target[property]
            } else if ((<string>property) == 'runtime') {
                return target[property]
            } else if ((<string>property) == 'createdBy') {
                return target[property]
            } else if ((<string>property) == 'updatedBy') {
                return target[property]
            } else if ((<string>property) == 'createdAt') {
                return target[property]
            } else if ((<string>property) == 'updatedAt') {
                return target[property]
            }
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'name' ||
                prop === 'config' ||
                prop === 'mappings' ||
                prop === 'updatedBy'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}

function makeCollectionItemsProxy(item: any) {
    return new Proxy(item, {
        get: function (target, property, receiver) {
            if ((<string>property) == 'save') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'destroy') {
                return async (...args: any) => {
                    target.set('identifier', target.identifier + "_d" + Date.now())
                    target.save()
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'set') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'changed') {
                return async (...args: any) => {
                    return await target[property].apply(target, args)
                }
            } else if ((<string>property) == 'itemId') {
                return target[property]
            } else if ((<string>property) == 'collectionId') {
                return target[property]
            } 
        },
        set: function (target, prop, value, receiver) {
            if (
                prop === 'itemId' ||
                prop === 'collectionId'
            ) {
                target[prop] = value
                return true
            } else {
                return false
            }
        }
    })
}

class llmUtils {
    #context: Context // hard private field to avoid access to it from action (to avoid ability to change tennantId)
    #mng: ModelManager

    public constructor(context: Context) {
        this.#context = context
        this.#mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
    }

    public async generateItemTextData(item: Item, name: string, attrIdents:[string]) {
        const attrsArray: Attribute[] = []
        let attrs: any = []
        const attrGroups = this.#mng.getAttrGroups()
        for (const attrIdent of attrIdents) {
            loop1:
            for (const group of attrGroups) {
                const attributes = group.getAttributes()
                for (const attr of attributes) {
                    if (attrIdent === attr.identifier) {
                        attrsArray.push(attr)
                        break loop1
                    }
                }
            }
        }

        const notAllowedAttributes = this.#context.getNotViewItemAttributes(item) || []

        attrs = attrsArray.filter((elem:any) => !notAllowedAttributes.includes(elem.identifier))

        let description = name +'\n\n'

        for (const attr of attrs) {
            const val = item.values[attr.identifier]
            if (!val) continue
            if (attr.type == 7 && attr.lov) {
                let lov: any = this.#mng.getCache().get('LOV_' + attr.lov)
                if (!lov) {
                    lov = await LOV.applyScope(this.#context).findByPk(attr.lov)
                    this.#mng.getCache().set('LOV_' + attr.lov, lov, 60 * 60)
                }

                if (Array.isArray(val)) {
                    const text = val.map(v => lov.values.find((vv:any) => vv.id == v)?.value.ru).join(', ')
                    description += `${attr.name.ru}: ${text}\n`
                } else {
                    description += `${attr.name.ru}: ${lov.values.find((v:any) => v.id == val)?.value.ru}\n`
                }
            } else if (attr.type == 9) {
                const result = await checkRelationAttrDisplayValue(this.#context.getCurrentUser()!.tenantId, attr, val, 'ru', null, this.#mng.getCache())
                description += `${attr.name.ru}: ${result}\n`
            } else {
                description += `${attr.name.ru}: ${val}\n`
            }
        }
        return description
    }

    public async generateItemAttributesData(item: Item, attrIdents: [string], language: string = 'ru') {
        console.log(language)
        const attrsArray: Attribute[] = []
        let attrs: any = []
        const attrGroups = this.#mng.getAttrGroups()
        for (const attrIdent of attrIdents) {
            loop1:
            for (const group of attrGroups) {
                const attributes = group.getAttributes()
                for (const attr of attributes) {
                    if (attrIdent === attr.identifier) {
                        attrsArray.push(attr)
                        break loop1
                    }
                }
            }
        }

        const notAllowedAttributes = this.#context.getNotViewItemAttributes(item) || []

        attrs = attrsArray.filter((elem: any) => !notAllowedAttributes.includes(elem.identifier))

        const attributes = []
        for (const attr of attrs) {
            const value: any = {}

            value.id = attr.identifier
            value.name = attr.name[language]

            switch (attr.type) {
                case 2:
                    value.type = 'Boolean'
                    break
                case 3:
                    value.type = 'Integer'
                    break
                case 4:
                    value.type = 'Decimal'
                    break
                default:
                    value.type = 'String'
                    break
            }

            const description = (attr.options.find((elem: any) => elem.name === 'description'))?.value
            value.description = description ? description : ''

            const hint = attr.options.find((elem: any) => elem.name === 'ai_hint')?.value
            if (typeof hint === 'string' && hint.trim()) value.ai_hint = hint.trim()

            if (attr.type === 7 && attr.lov) {
                const dictionary = []
                let lov: any = this.#mng.getCache().get('LOV_' + attr.lov)
                if (!lov) {
                    lov = await LOV.applyScope(this.#context).findByPk(attr.lov)
                    this.#mng.getCache().set('LOV_' + attr.lov, lov, 60 * 60)
                }

                for (const lovValue of lov.values) {
                    if (lovValue.id && lovValue.value[language]) {
                        dictionary.push({
                            id: String(lovValue.id),
                            value: lovValue.value[language]
                        })
                    }

                    if (dictionary.length > 0) {
                        value.dictionary = dictionary

                        const multivalue = attr.options.some((elem: any) => elem.name === 'multivalue' && elem.value === 'true')
                        value.multivalue = multivalue
                    }
                }
            }

            if (value.id && value.name) attributes.push(value)
        }
        return attributes
    }
}

export class ActionUtils {
    #context: Context // hard private field to avoid access to it from action (to avoid ability to change tennantId)
    #mng: ModelManager

    public constructor(context: Context) {
        this.#context = context
        this.#mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
    }

    public getCache() { return this.#mng.getCache() }

    public getAttrGroups() {
        // TODO maybe we need to return copy of the data to avoid changing?
        return this.#mng.getAttrGroups()
    }

    public getUserToken() {
        return this.#context.getUserToken()
    }

    public getNotEditItemAttributes(item: Item) {
        return this.#context.getNotEditItemAttributes(item)
    }

    public getNotViewItemAttributes(item: Item) {
        return this.#context.getNotViewItemAttributes(item)
    }

    public canEditItem(item: Item) {
        return this.#context.canEditItem(item)
    }

    public canViewItem(item: Item) {
        return this.#context.canViewItem(item)
    }

    public executeActionRemotely(itemId: number | string, actionIdentifier: string, data: string | null = null) {
        void executeActionOnRemoteServers({
            servers: process.env.OPENPIM_SERVERS,
            token: this.#context.getUserToken(),
            serverUuid: ModelsManager.getInstance().getServerUuid(),
            itemId,
            actionIdentifier,
            data,
            isRemoteExecution: this.#context.isRemoteActionExecution(),
            fetch,
            logger
        })
    }

    public getUserByLogin(login: string) {
        const userWrapper = this.#mng.getUsers().find(user => user.getUser().login === login)
        return userWrapper ? userWrapper.getUser() : null
    }

    public getUsers() {
        return this.#mng.getUsers()
    }

    public getTypeByIdentifier(typeIdent: string) {
        const typeNode = this.#mng.getTypeByIdentifier(typeIdent)
        return typeNode ? typeNode.getValue() : null
    }

    public getRelations() {
        // TODO maybe we need to return copy of the data to avoid changing?
        return this.#mng.getRelations()
    }

    public getChannels() {
        // TODO maybe we need to return copy of the data to avoid changing?
        return this.#mng.getChannels()
    }

    public getItemAttributes(item: Item, groupIdentifier?: string) {
        return this.getItemAttributesForGroups(item, groupIdentifier ? [groupIdentifier] : undefined)
    }

    public getItemAttributesForGroups(item: Item, groupIdentifiers?: string[]) {
        const arr = this.getItemAttributesObjectForGroups(item, groupIdentifiers)
        return arr.map(elem => elem.identifier)
    }

    public getItemAttributesObject(item: Item, groupIdentifier?: string) {
        return this.getItemAttributesObjectForGroups(item, groupIdentifier ? [groupIdentifier] : undefined)
    }

    public getItemAttributesObjectForGroups(item: Item, groupIdentifiers?: string[]) {
        const attrArr: Attribute[] = []
        const unique: any = {}

        this.#mng.getAttrGroups().forEach(group => {
            if (group.getGroup().visible && (!groupIdentifiers || groupIdentifiers.includes(group.getGroup().identifier))) {
                group.getAttributes().forEach(attr => {
                    if (!isItemAttributeVisible(attr, item) || unique[attr.identifier]) return
                    unique[attr.identifier] = true
                    attrArr.push(attr)
                })
            }
        })

        return attrArr
    }

    public getItemAttributesGroupsObject(item: Item, groupIdentifiers?: string[]) {
        let attrArr: Attribute[] = []
        const groupArr: Record<string, any> = {}
        const unique: any = {}

        this.#mng.getAttrGroups().forEach(group => {
            if (group.getGroup().visible && (!groupIdentifiers || groupIdentifiers.includes(group.getGroup().identifier))) {
                const group_: string = group.getGroup().identifier
                group.getAttributes().forEach(attr => {
                    if (!isItemAttributeVisible(attr, item) || unique[attr.identifier]) return
                    unique[attr.identifier] = true
                    attrArr = typeof groupArr[`${group_}`] !== 'undefined' ? groupArr[`${group_}`] : []
                    attrArr.push(attr)
                    groupArr[`${group_}`] = attrArr
                    attrArr = []
                })
            }
        })

        return groupArr
    }

    public getRelationAttributes(rel: ItemRelation, groupIdentifier?: string) {
        const attrArr = this.getRelationAttributeObjects(rel, groupIdentifier)
        return attrArr.map(elem => elem.identifier)
    }

    public getRelationAttributeObjects(rel: ItemRelation, groupIdentifier?: string) {
        const attrArr: Attribute[] = []

        this.#mng.getAttrGroups().forEach(group => {
            if (group.getGroup().visible && (!groupIdentifier || group.getGroup().identifier === groupIdentifier)) {
                group.getAttributes().forEach(attr => {
                    if (attr.relations.includes(rel.relationId)) {
                        if (!attrArr.find(tst => tst.identifier === attr.identifier)) attrArr.push(attr)
                    }
                })
            }
        })
        return attrArr
    }

    public formatDate(date: Date, format: string) {
        return dateFormat(date, format)
    }

    private a: any = { "(": "_", ")": "_", "\"": "_", "'": "_", " ": "_", "Ё": "YO", "Й": "I", "Ц": "TS", "У": "U", "К": "K", "Е": "E", "Н": "N", "Г": "G", "Ш": "SH", "Щ": "SCH", "З": "Z", "Х": "H", "Ъ": "'", "ё": "yo", "й": "i", "ц": "ts", "у": "u", "к": "k", "е": "e", "н": "n", "г": "g", "ш": "sh", "щ": "sch", "з": "z", "х": "h", "ъ": "'", "Ф": "F", "Ы": "I", "В": "V", "А": "a", "П": "P", "Р": "R", "О": "O", "Л": "L", "Д": "D", "Ж": "ZH", "Э": "E", "ф": "f", "ы": "i", "в": "v", "а": "a", "п": "p", "р": "r", "о": "o", "л": "l", "д": "d", "ж": "zh", "э": "e", "Я": "Ya", "Ч": "CH", "С": "S", "М": "M", "И": "I", "Т": "T", "Ь": "'", "Б": "B", "Ю": "YU", "я": "ya", "ч": "ch", "с": "s", "м": "m", "и": "i", "т": "t", "ь": "_", "б": "b", "ю": "yu" };
    public transliterate(word: string) {
        return word.split('').map((char) => {
            return this.a[char] || char;
        }).join("")
    }

    public runAs(login: string) {
        const ctx = Context.createAs(login, this.#context.getCurrentUser()!.tenantId)
        this.#context = ctx
    }

    public async saveFile(item: Item, filepath: string, mimetype: string | null, originalFilename: string | null, clean = false) {
        const fm = FileManager.getInstance()
        var stats = FS.statSync(filepath)
        await fm.saveFile(this.#context.getCurrentUser()!.tenantId, item, filepath, mimetype, originalFilename, stats.size, clean)
        item.fileOrigName = originalFilename || ''
        item.mimeType = mimetype || ''
    }

    public async getStoragePath(item: Item) {
        const storage = StorageFactory.getStorageInstance()
        if (!storage.isStorageExternal()) {
            return !item.storagePath ? null : FileManager.getInstance().getFilesRoot() + item.storagePath
        } else {
            const tmpFile = os.tmpdir() + '/' + Date.now()
            const input = await storage.getReadStream(item)
            if (!input) throw new Error(`Failed to receive read streem for item with id: ${item.id}`)
            const out = FS.createWriteStream(tmpFile)
            await pipe(input, out)
            return tmpFile
        }
    }

    public async runLibraryAction(context: any, actionIdentifier: string, ...args: any[]) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)

        let action = mng.getActions().find(act => act.identifier === actionIdentifier)
        if (!action) {
            throw new Error('Failed to find action by identifier: ' + actionIdentifier + ', tenant: ' + mng.getTenantId())
        }

        const startTS = Date.now()
        logger.debug(`Starting action ${action.identifier} at ${startTS}`)
        try {
            const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor;
            const func = new AsyncFunction('...args', action.code)
            const res = await func.call(context, ...args)
            const finishTS = Date.now()
            logger.debug(`Finished action ${action.identifier} at ${finishTS}, duration is ${finishTS - startTS}`)
            return res
        } catch (err: any) {
            logger.error(`Failed to execute action ${action.identifier} -> [${action.code}] for item with error: ${err.message}`)
            throw err
        }
    }

    public async processItemAction(actionIdentifier: string, event: string, item: Item, newParent: string, newName: string, newValues: any, newChannels: any, isImport: boolean, transaction: Transaction | null = null) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)

        let action = mng.getActions().find(act => act.identifier === actionIdentifier)
        if (!action) {
            throw new Error('Failed to find action by identifier: ' + actionIdentifier + ', tenant: ' + mng.getTenantId())
        }

        const context = this.#context
        return await processActions(mng, [action], {
            setTimeout: setTimeout,
            Op: Op,
            event: event,
            user: context.getCurrentUser()?.login,
            roles: context.getUser()?.getRoles(),
            utils: new ActionUtils(context),
            llmUtils: new llmUtils(context),
            system: { fs, exec, awaitExec, fetch, URLSearchParams, mailer, nodemailerNTLMAuth, http, https, http2, moment, XLSX, archiver, stream, pipe, FS, KafkaJS, extractzip, HtmlValidate, uuid },
            isImport: isImport,
            item: makeItemProxy(item, event, context, transaction), 
            values: newValues, 
            channels: newChannels, 
            name: newName,
            parent: newParent,
            models: {
                item: makeModelProxy(Item.applyScope(context), makeItemProxy, transaction),
                itemRelation: makeModelProxy(ItemRelation.applyScope(context), makeItemRelationProxy, transaction),
                lov: makeModelProxy(LOV.applyScope(context), makeLOVProxy),
                template: makeModelProxy(Template.applyScope(context), makeTemplateProxy),
                channel: makeModelProxy(Channel.applyScope(context), makeChannelProxy),
                collectionItems: makeModelProxy(CollectionItems.applyScope(context), makeCollectionItemsProxy),
                literal: sequelize.literal,
                process: Process.applyScope(context),
                Item,
                ItemRelation
            }
        })
    }

    public async nextId(seqName: string) {
        const results: any = await sequelize.query("SELECT nextval('" + seqName + "')", {
            type: QueryTypes.SELECT
        });
        return (results[0]).nextval
    }

    public async createItem(parentIdentifier: string, typeIdentifier: string, identifier: string, name: any, values: any, skipActions = false, transaction: Transaction | null = null) {
        if (!/^[A-Za-z0-9_-]*$/.test(identifier)) throw new Error('Identifier must not has spaces and must be in English only: ' + identifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)

        const tst = await Item.applyScope(this.#context).findOne({
            where: {
                identifier: identifier
            }, transaction
        })
        if (tst) {
            throw new Error('Identifier: ' + identifier + ' already exists, tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
        const type = mng.getTypeByIdentifier(typeIdentifier)
        if (!type) {
            throw new Error('Failed to find type by identifier: ' + typeIdentifier + ', tenant: ' + mng.getTenantId())
        }
        const nTypeId = type.getValue()!.id;

        const results: any = await sequelize.query("SELECT nextval('items_id_seq')", {
            type: QueryTypes.SELECT
        });
        const id = (results[0]).nextval

        let path: string
        if (parentIdentifier) {
            const parentItem = await Item.applyScope(this.#context).findOne({
                where: {
                    identifier: parentIdentifier
                }
            })
            if (!parentItem) {
                throw new Error('Failed to find parent item by identifier: ' + parentIdentifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
            }

            const parentType = mng.getTypeById(parentItem.typeId)!
            const tstType = parentType.getChildren().find(elem => (elem.getValue().id === nTypeId) || (elem.getValue().link === nTypeId))
            if (!tstType) {
                throw new Error('Failed to create item with type: ' + nTypeId + ' under type: ' + parentItem.typeId + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
            }

            parentIdentifier = parentItem.identifier
            path = parentItem.path + "." + id
        } else {
            const tstType = mng.getRoot().getChildren().find(elem => elem.getValue().id === nTypeId)
            if (!tstType) {
                throw new Error('Failed to create root item with type: ' + nTypeId + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
            }

            parentIdentifier = ''
            path = '' + id
        }

        if (!this.#context.canEditItem2(nTypeId, path)) {
            throw new Error('User :' + this.#context.getCurrentUser()?.login + ' can not create such item , tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const item = Item.build({
            id: id,
            path: path,
            relations: {},
            identifier: identifier,
            tenantId: this.#context.getCurrentUser()!.tenantId,
            createdBy: this.#context.getCurrentUser()!.login,
            updatedBy: this.#context.getCurrentUser()!.login,
            name: name,
            typeId: nTypeId,
            typeIdentifier: type.getValue().identifier,
            parentIdentifier: parentIdentifier,
            values: null,
            fileOrigName: '',
            storagePath: '',
            mimeType: ''
        })

        if (!values) values = {}

        // method has been called from action with opened transaction
        if (transaction) {
            if (!skipActions) await processItemActions(this.#context, EventType.BeforeCreate, item, parentIdentifier, name, values, {}, false, false, false, transaction)
            filterValuesNotAllowed(this.#context.getNotEditItemAttributes2(nTypeId, path), values)
            checkValues(mng, values)
            item.values = values
            let relAttributesData: any = []
            relAttributesData = await checkRelationAttributes(this.#context, mng, item, values, transaction, skipActions)
            await item.save({ transaction })
            await createRelationsForItemRelAttributes(this.#context, relAttributesData, transaction)
            if (!skipActions) await processItemActions(this.#context, EventType.AfterCreate, item, parentIdentifier, name, values, {}, false, false, false, transaction)
        } else {
            const localTransaction = await sequelize.transaction()
            try {
                if (!skipActions) await processItemActions(this.#context, EventType.BeforeCreate, item, parentIdentifier, name, values, {}, false, false, false, localTransaction)
                filterValuesNotAllowed(this.#context.getNotEditItemAttributes2(nTypeId, path), values)
                checkValues(mng, values)
                item.values = values
                let relAttributesData: any = []
                relAttributesData = await checkRelationAttributes(this.#context, mng, item, values, localTransaction, skipActions)
                await item.save({ transaction: localTransaction })
                await createRelationsForItemRelAttributes(this.#context, relAttributesData, localTransaction)
                await localTransaction.commit()
                if (!skipActions) await processItemActions(this.#context, EventType.AfterCreate, item, parentIdentifier, name, values, {}, false, false, false, null)
            } catch(err: any) {
                if (localTransaction) await localTransaction.rollback()
                logger.error("Failed to create item with identifier " + identifier)
                logger.error(err.message)
            }
        }

        if (audit.auditEnabled()) {
            const itemChanges: ItemChanges = {
                typeIdentifier: item.typeIdentifier,
                parentIdentifier: item.parentIdentifier,
                name: item.name,
                values: values
            }
            audit.auditItem(ChangeType.CREATE, item.id, item.identifier, { added: itemChanges }, this.#context.getCurrentUser()!.login, item.createdAt)
        }

        return makeItemProxy(item, 'createItem', this.#context)
    }

    /* public async createItemRelation(relationIdentifier: string, identifier: string, itemIdentifier: string, targetIdentifier: string, values: any, skipActions = false) {
        let result = null
        const transaction = await sequelize.transaction()
        try {
            result = await this.createItemRelationTransactional(relationIdentifier, identifier, itemIdentifier, targetIdentifier, values, skipActions, transaction)
            await transaction.commit()
            return result
        } catch(err:any) {
            await transaction.rollback()
            logger.error("Failed to create itemRelation with identifier " + identifier)
            logger.error(err.message)
        }
        return result
    } */

    public async createItemRelation(relationIdentifier: string, identifier: string, itemIdentifier: string, targetIdentifier: string, values: any, skipActions = false, transaction: Transaction | null = null, processRelationAttributes = true) {
        if (!/^[A-Za-z0-9_-]*$/.test(identifier)) throw new Error('Identifier must not has spaces and must be in English only: ' + identifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)

        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
        const rel = mng.getRelationByIdentifier(relationIdentifier)
        if (!rel) {
            throw new Error('Failed to find relation by identifier: ' + relationIdentifier + ', tenant: ' + mng.getTenantId())
        }

        if (!this.#context.canEditItemRelation(rel.id)) {
            throw new Error('User :' + this.#context.getCurrentUser()?.login + ' can not edit item relation:' + rel.identifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const tst = await ItemRelation.applyScope(this.#context).findOne({
            where: {
                identifier: identifier
            }, transaction
        })
        
        if (tst) {
            throw new Error('Identifier: ' + identifier + ' already exists, tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const item = await Item.applyScope(this.#context).findOne({ where: { identifier: itemIdentifier }, transaction })
        if (!item) {
            throw new Error('Failed to find item by id: ' + itemIdentifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const targetItem = await Item.applyScope(this.#context).findOne({ where: { identifier: targetIdentifier }, transaction })
        if (!targetItem) {
            throw new Error('Failed to find target item by id: ' + targetIdentifier + ', tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }

        const tst3 = rel.targets.find((typeId: number) => typeId === targetItem.typeId)
        if (!tst3) {
            throw new Error('Relation with id: ' + relationIdentifier + ' can not have target with type: ' + targetItem.typeId + ', tenant: ' + mng.getTenantId())
        }

        if (!rel.multi) {
            const count = await ItemRelation.applyScope(this.#context).count({
                where: {
                    itemIdentifier: itemIdentifier,
                    relationId: rel.id
                }, transaction
            })

            if (count > 0) {
                throw new Error('Relation with id: ' + itemIdentifier + ' can not have more then one target, tenant: ' + mng.getTenantId())
            }
        }

        const itemRelation = ItemRelation.build({
            identifier: identifier,
            tenantId: this.#context.getCurrentUser()!.tenantId,
            createdBy: this.#context.getCurrentUser()!.login,
            updatedBy: this.#context.getCurrentUser()!.login,
            relationId: rel.id,
            relationIdentifier: rel.identifier,
            itemId: item.id,
            itemIdentifier: item.identifier,
            targetId: targetItem.id,
            targetIdentifier: targetItem.identifier,
            values: null
        })

        if (!values) values = {}

        if (transaction) {
            if (!skipActions) await processItemRelationActions(this.#context, EventType.BeforeCreate, itemRelation, null, values, false, true, transaction)
            filterValues(this.#context.getEditItemRelationAttributes(rel.id), values)
            checkValues(mng, values)
            itemRelation.values = values
            if(processRelationAttributes) await updateItemRelationAttributes(this.#context, mng, itemRelation, false, transaction, skipActions)
            await itemRelation.save({ transaction })
            await refreshItemRelationVisibilityPaths(this.#context, mng, [itemRelation.targetId], [itemRelation.relationId], transaction)
            if (!skipActions) await processItemRelationActions(this.#context, EventType.AfterCreate, itemRelation, null, values, false, true, transaction)
        } else {
            const localTransaction = await sequelize.transaction()
            try {
                if (!skipActions) await processItemRelationActions(this.#context, EventType.BeforeCreate, itemRelation, null, values, false, true, localTransaction)
                filterValues(this.#context.getEditItemRelationAttributes(rel.id), values)
                checkValues(mng, values)
                itemRelation.values = values
                if(processRelationAttributes) await updateItemRelationAttributes(this.#context, mng, itemRelation, false, localTransaction, skipActions)
                await itemRelation.save({ transaction: localTransaction })
                await refreshItemRelationVisibilityPaths(this.#context, mng, [itemRelation.targetId], [itemRelation.relationId], localTransaction)
                await localTransaction.commit()
                if (!skipActions) await processItemRelationActions(this.#context, EventType.AfterCreate, itemRelation, null, values, false, true, null)
            } catch(err: any) {
                if (localTransaction) await localTransaction.rollback()
                logger.error("Failed to create itemRelation with identifier " + identifier)
                logger.error(err.message)
            }
        }

        if (audit.auditEnabled()) {
            const itemRelationChanges: ItemRelationChanges = {
                relationIdentifier: itemRelation.relationIdentifier,
                itemIdentifier: itemRelation.itemIdentifier,
                targetIdentifier: itemRelation.targetIdentifier,
                values: values
            }
            audit.auditItemRelation(ChangeType.CREATE, itemRelation.id, itemRelation.identifier, { added: itemRelationChanges }, this.#context.getCurrentUser()!.login, itemRelation.createdAt)
        }

        return makeItemRelationProxy(itemRelation, 'createItemRelation', this.#context)
    }

    /* public async removeItemRelation(id: string) {
        let result = false
        const transaction = await sequelize.transaction()
        try {
            result = await this.removeItemRelationTransactional(id, this.#context, transaction)
            await transaction.commit()
            return result
        } catch(err:any) {
            await transaction.rollback()
            logger.error("Failed to remove itemRelation with id " + id)
            logger.error(err.message)
        }
        return result
    } */

    public async removeItemRelation(id: string, transaction: Transaction | null = null, processRelationAttribute = true) {
        const context = this.#context
        context.checkAuth()

        const mng = ModelsManager.getInstance().getModelManager(context.getCurrentUser()!.tenantId)
        const nId = parseInt(id)

        const itemRelation = await ItemRelation.applyScope(context).findByPk(nId, { transaction })
        if (!itemRelation) {
            throw new Error('Failed to find item relation by id: ' + nId + ', tenant: ' + context.getCurrentUser()!.tenantId)
        }

        if (!context.canEditItemRelation(itemRelation.relationId)) {
            throw new Error('User :' + context.getCurrentUser()?.login + ' can not edit item relation:' + itemRelation.relationId + ', tenant: ' + context.getCurrentUser()!.tenantId)
        }

        const oldIdentifier = itemRelation.identifier
        if (transaction) {
            const actionResponse = await processItemRelationActions(context, EventType.BeforeDelete, itemRelation, null, null, false, true, transaction)

            itemRelation.updatedBy = context.getCurrentUser()!.login
            if (actionResponse.some((resp) => resp.result === 'cancelDelete')) {
                await itemRelation.save({ transaction })
                return true
            }
    
            if(processRelationAttribute) await updateItemRelationAttributes(context, mng, itemRelation, true, transaction)
    
            // we have to change identifier during deletion to make possible that it will be possible to make new type with same identifier
            
            itemRelation.identifier = itemRelation.identifier + '_d_' + Date.now()
    
            await itemRelation.save({ transaction })
            await itemRelation.destroy({ transaction })
            await refreshItemRelationVisibilityPaths(context, mng, [itemRelation.targetId], [itemRelation.relationId], transaction)
    
            await processItemRelationActions(context, EventType.AfterDelete, itemRelation, null, null, false, true, transaction)
        } else {
            const localTransaction = await sequelize.transaction()
            try {
                const actionResponse = await processItemRelationActions(context, EventType.BeforeDelete, itemRelation, null, null, false, true, localTransaction)
                itemRelation.updatedBy = context.getCurrentUser()!.login
                if (actionResponse.some((resp) => resp.result === 'cancelDelete')) {
                    await itemRelation.save({ transaction: localTransaction })
                    await localTransaction.commit()
                    return true
                }
                if(processRelationAttribute) await updateItemRelationAttributes(context, mng, itemRelation, true, localTransaction)
                itemRelation.identifier = itemRelation.identifier + '_d_' + Date.now()
                await itemRelation.save({ transaction: localTransaction })
                await itemRelation.destroy({ transaction: localTransaction })
                await refreshItemRelationVisibilityPaths(context, mng, [itemRelation.targetId], [itemRelation.relationId], localTransaction)
                await localTransaction.commit()
                await processItemRelationActions(context, EventType.AfterDelete, itemRelation, null, null, false, true, null)
            } catch(err: any) {
                if (localTransaction) await localTransaction.rollback()
                logger.error("Failed to remove itemRelation with identifier " + id)
                logger.error(err.message)
            }
        }

        if (audit.auditEnabled()) {
            const itemRelationChanges: ItemRelationChanges = {
                relationIdentifier: itemRelation.relationIdentifier,
                itemIdentifier: itemRelation.itemIdentifier,
                targetIdentifier: itemRelation.targetIdentifier,
                values: itemRelation.values
            }
            audit.auditItemRelation(ChangeType.DELETE, itemRelation.id, oldIdentifier, { deleted: itemRelationChanges }, context.getCurrentUser()!.login, itemRelation.updatedAt)
        }

        return true
    }

    public async createProcess(identifier: string, title: string, active: boolean = true, status: string = '', log: string = '', runtime: any = {}): Promise<Process> {
        return procResolvers.Mutation.createProcess(null, { identifier, title, active, status, log, runtime }, this.#context)
    }

    public async saveProcessFile(process: Process, filepath: string, mimetype: string | null, originalFilename: string | null, clean = false) {
        const fm = FileManager.getInstance()
        await fm.saveProcessFile(this.#context.getCurrentUser()!.tenantId, process, filepath, mimetype || '', originalFilename || '', clean)
    }

    public async createChannelExecution(channelId: number, status: number, startTime: Date, finishTime: Date, log: string) {
        const chanExec = await sequelize.transaction(async (t: any) => {
            return await ChannelExecution.create({
                tenantId: this.#context.getCurrentUser()!.tenantId,
                channelId: channelId,
                status: status,
                startTime: startTime,
                finishTime: finishTime,
                storagePath: '',
                log: log,
                createdBy: 'system',
                updatedBy: 'system',
            }, { transaction: t })
        })
        chanExec.save()
        return chanExec
    }

    public async triggerChannel(channelIdentifier: string, language: string, data: any = null, context?: Context) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
        const chan = mng.getChannels().find(chan => chan.identifier === channelIdentifier)
        if (!chan) {
            throw new Error('Failed to find channel by identifier: ' + channelIdentifier + ', tenant: ' + mng.getTenantId())
        }
        if (!this.#context.canEditChannel(chan.identifier) || chan.tenantId !== this.#context.getCurrentUser()?.tenantId) {
            throw new Error('User ' + this.#context.getCurrentUser()?.id + ' does not has permissions to triger channel, tenant: ' + this.#context.getCurrentUser()!.tenantId)
        }
        const channelMng = ChannelsManagerFactory.getInstance().getChannelsManager(this.#context.getCurrentUser()!.tenantId)
        await channelMng.triggerChannel(chan, language, data, context)
    }

    public async processRelationAttributes(item: Item,  values: any, transaction: Transaction | null = null, skipActions: Boolean = false) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
        const relAttributesData: any = await checkRelationAttributes(this.#context, mng, item, values, transaction, skipActions)
        await createRelationsForItemRelAttributes(this.#context, relAttributesData, transaction)
    }

    public async createAttribute(identifier: string,
        name: any,
        valid: string[],
        visible: string[],
        relations: string[],
        groups: string[],
        type: number = 1,
        lov: string = '',
        order: number = 1,
        options: any = [],
        multiLine: boolean = false,
        richText: boolean = false,
        languageDependent: boolean = false,
        skipActions = false ) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)

        const validIds = []
        for (const typeIdent of valid) {
            const type = mng.getTypeByIdentifier(typeIdent)
            if (!type) throw new Error(`Failed to find type by identifier: ${typeIdent}`)
            validIds.push(type.getValue().id)
        }

        const items = await Item.applyScope(this.#context).findAll({ where: { identifier: visible } })
        const visibleIds = items.map((item: any) => item.id)

        const relationIds = []
        for (const relIdent of relations) {
            const rel = mng.getRelationByIdentifier(relIdent)
            if (!rel) throw new Error(`Failed to find relation by identifier: ${relIdent}`)
            relationIds.push(rel.id)
        }

        if (groups.length === 0) throw new Error(`Groups are empty`)
        const groupIds = []
        const groupArr = []
        for (const groupIdent of groups) {
            const group = mng.getAttrGroups().find(grp => grp.getGroup().identifier === groupIdent)
            if (!group) throw new Error(`Failed to find group by identifier: ${groupIdent}`)
            groupIds.push(group.getGroup().id)
            groupArr.push(group)
        }

        const lovId = lov ? (await LOV.applyScope(this.#context).findOne({ where: { identifier: lov } }))?.id : 0

        const data = await Attribute.build({
            identifier: identifier,
            tenantId: this.#context.getCurrentUser()!.tenantId,
            createdBy: this.#context.getCurrentUser()!.login,
            updatedBy: this.#context.getCurrentUser()!.login,
            name: name || {},
            order: order != null ? order : 0,
            valid: validIds,
            visible: visibleIds,
            relations: relationIds,
            languageDependent: languageDependent || false,
            type: type || 1,
            pattern: '',
            errorMessage: { ru: "" },
            lov: lovId,
            richText: richText != null ? richText : false,
            multiLine: multiLine != null ? multiLine : false,
            options: options ? options : []
        })

        if (!skipActions) await processAttributeActions(this.#context, EventType.BeforeCreate, data, true)

        await data.save()

        for (let i = 0; i < groupArr.length; i++) {
            await groupArr[i].getGroup().addAttribute(data)
            groupArr[i].getAttributes().push(data)
        }

        if (!skipActions) await processAttributeActions(this.#context, EventType.AfterCreate, data, true)

        mng.upsertAttributeIndexes(data)

        for (let i = 0; i < mng.getAttrGroups().length; i++) {
            const grp = mng.getAttrGroups()[i]
            const idx = grp.getAttributes().findIndex((attr) => { return attr.id === data.id })
            if (idx !== -1) {
                await mng.reloadModelRemotely(data.id, grp.getGroup().id, 'ATTRIBUTE', false, this.#context.getUserToken())
            }
        }

        return data
    }

    public async removeAttribute(identifier: string, skipActions = false) {
        const mng = ModelsManager.getInstance().getModelManager(this.#context.getCurrentUser()!.tenantId)
        const attribute = mng.getAttributeByIdentifier(identifier, true)?.attr

        if (!attribute) throw new Error(`Failed to fins attribute by identifier: ${identifier}`)

        if (!skipActions) await processAttributeActions(this.#context, EventType.BeforeDelete, attribute, true)

        attribute.updatedBy = this.#context.getCurrentUser()!.login
        attribute.identifier = identifier + '_d_' + Date.now()
        await sequelize.transaction(async (t) => {
            await attribute!.save({ transaction: t })
            await attribute!.destroy({ transaction: t })
        })

        for (let i = 0; i < mng.getAttrGroups().length; i++) {
            const grp = mng.getAttrGroups()[i]
            const idx = grp.getAttributes().findIndex((attr) => { return attr.id === attribute.id })
            if (idx !== -1) {
                grp.getAttributes().splice(idx, 1)
                await mng.reloadModelRemotely(attribute.id, grp.getGroup().id, 'ATTRIBUTE', true, this.#context.getUserToken())
            }
        }

        mng.removeAttributeFromIndexes(attribute.id)

        if (!skipActions) await processAttributeActions(this.#context, EventType.AfterDelete, attribute, true)
    }
}
