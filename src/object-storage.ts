import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException
} from "@aws-sdk/client-s3";

export class ObjectStorage {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor() {
    const endpoint = new URL(process.env.OBJECT_STORAGE_ENDPOINT || "http://127.0.0.1:9000");
    this.client = new S3Client({
      endpoint: endpoint.toString(),
      forcePathStyle: true,
      region: process.env.OBJECT_STORAGE_REGION || "us-east-1",
      credentials: {
        accessKeyId: process.env.OBJECT_STORAGE_ACCESS_KEY || "parikshahub",
        secretAccessKey: process.env.OBJECT_STORAGE_SECRET_KEY || "local-development-only"
      }
    });
    this.bucket = process.env.OBJECT_STORAGE_BUCKET || "parikshahub";
  }

  async ensureBucket() {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if (!(error instanceof S3ServiceException) || error.$metadata.httpStatusCode !== 404) throw error;
      try {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      } catch (createError) {
        if (
          !(createError instanceof S3ServiceException) ||
          createError.$metadata.httpStatusCode !== 409
        ) throw createError;
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      }
    }
  }

  async put(key: string, contents: Buffer, contentType: string) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: contents,
      ContentType: contentType
    }));
  }

  async get(key: string) {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new Error(`object storage returned an empty body for ${key}`);
    return Buffer.from(await result.Body.transformToByteArray());
  }

  close() {
    this.client.destroy();
  }
}
