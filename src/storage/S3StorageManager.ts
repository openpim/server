import * as fs from 'fs'
import { S3Client, PutObjectCommand, PutObjectCommandInput, GetObjectCommand, DeleteObjectCommand, GetObjectCommandOutput } from "@aws-sdk/client-s3"
import contentDisposition = require('content-disposition')
import { StorageManager } from "./StorageManager"
import { Item } from "../models/items"
import { ModelManager } from '../models/manager'
import { createReadStream } from "fs"
import { Readable } from "stream"
import logger from '../logger'

class S3StorageManager extends StorageManager {
    private s3Client: S3Client
    private bucketName: string

    constructor() {
        super()
        const serverConfig = ModelManager.getServerConfig()
        this.s3Client = new S3Client({
            region: serverConfig.storage.access.AWS_REGION,
            endpoint: serverConfig.storage.access.AWS_ENDPOINT,
            credentials: {
                accessKeyId: serverConfig.storage.access.AWS_ACCESS_KEY_ID!,
                secretAccessKey: serverConfig.storage.access.AWS_SECRET_ACCESS_KEY!
            },
            requestHandler: {
                httpsAgent: { maxSockets: Infinity }
            },
            forcePathStyle: serverConfig.storage.forcePathStyle || false
    })
        this.bucketName = serverConfig.storage.access.AWS_BUCKET_NAME!
    }

    public async removeFile(item: Item): Promise<boolean> {
        const params:any = {
            Bucket: this.bucketName,
            Key: item.id.toString()
        }

        const serverConfig = ModelManager.getServerConfig()
        if (serverConfig.storage?.nullOnDelete) params.VersionId = 'null'

        try {
            await this.s3Client.send(new DeleteObjectCommand(params))
            return true
        } catch (err) {
            console.error(`Error deleting file from S3: ${err}`)
            return false
        }
    }

    public async saveFile(item: Item, filepath: string, mimetype: string, originalFilename: string | null, clean: boolean): Promise<void> {
        const params: PutObjectCommandInput = {
            Bucket: this.bucketName,
            Key: item.id.toString(),
            Body: createReadStream(filepath),
            ContentType: mimetype
        }
        if (originalFilename) {
            params.ContentDisposition = contentDisposition(originalFilename, { type: 'inline' })
        }

        try {
            await this.s3Client.send(new PutObjectCommand(params))

            if (clean) {
                fs.unlinkSync(filepath)
            }
        } catch (err) {
            console.error(`Error uploading file to S3: ${err}`)
        }
    }

    public async getReadStream(item: Item): Promise<Readable | null> {
        logger.debug(`getReadStream for item with id: ${item.id}`)
        const params = {
            Bucket: this.bucketName,
            Key: item.id.toString()
        }

        try {
            const { Body } = await this.s3Client.send(new GetObjectCommand(params)) as GetObjectCommandOutput & { Body: Readable }
            if (!Body) {
                throw new Error('Failed to retrieve file body from S3')
            }

            logger.debug(`getReadStream body: ${Body}`)
            return Body
        } catch (err) {
            console.error(`Error getting file from S3: ${err}`)
            return null
        }
    }

    public isStorageExternal(): boolean {
        return true
    }
}

export { S3StorageManager }
