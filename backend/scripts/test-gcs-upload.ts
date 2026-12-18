import { uploadImageFromBuffer } from '../services/google-cloud-storage.js';
import { stampedUrl } from '../services/public-file-url.js';
import fs from 'fs';

async function test() {
  try {
    console.log('Testing GCS upload...');
    const buffer = Buffer.from('test-image-data');
    const result = await uploadImageFromBuffer(buffer, 'test/test-upload.txt', 'text/plain');
    // Same file every run, so open it by a stamped address.
    console.log('Upload success:', { ...result, publicUrl: stampedUrl(result.publicUrl) });
  } catch (error) {
    console.error('Upload failed:', error);
  }
}

test();
