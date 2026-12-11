import { createHash } from 'node:crypto';
import type { ImageContent } from '@agentclientprotocol/sdk';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';

export async function uploadAcpImages(client: KodaXHostClient<'local'>, sessionId: string, images: ImageContent[]) {
  const { blobChunkBytes: chunkBytes, maxBlobBytes } = client.handshake.limits;
  if (!chunkBytes) throw new Error('The Host did not advertise an image upload chunk size.');
  if (images.length > 32) throw new HostProtocolError('invalid_params', 'An input may include at most 32 images.');
  const decoded = images.map(({ mimeType, data }) => {
    if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mimeType)) {
      throw new HostProtocolError('invalid_params', 'Image MIME type must be image/jpeg, image/png, image/gif or image/webp.');
    }
    if (maxBlobBytes && Buffer.byteLength(data, 'base64') > maxBlobBytes) {
      throw new HostProtocolError('invalid_params', `An image may hold at most ${maxBlobBytes} bytes.`);
    }
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== data) {
      throw new HostProtocolError('invalid_params', 'Image data must be nonempty, valid base64.');
    }
    return { bytes, mimeType };
  });
  const attachments = [];
  for (const { bytes, mimeType } of decoded) {
    const { blobId, received } = await client.call('blob.begin', { requestId: createRequestId(), sessionId,
      mediaType: mimeType, byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
    for (let offset = received; offset < bytes.length;) {
      const data = bytes.subarray(offset, offset + chunkBytes).toString('base64');
      const result = await client.call('blob.write', { requestId: createRequestId(), sessionId, blobId, offset, data });
      offset = result.received;
    }
    const { blob } = await client.call('blob.commit', { requestId: createRequestId(), sessionId, blobId });
    attachments.push({ blobId: blob.blobId });
  }
  return attachments;
}
