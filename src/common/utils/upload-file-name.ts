import * as fs from 'fs';

/**
 * Multer dùng memory storage thì có `buffer`, disk storage thì chỉ có `path`.
 * Đọc được cả hai để không phụ thuộc vào cấu hình Multer toàn cục.
 */
export function readUploadedFileBuffer(file: {
  buffer?: Buffer | null;
  path?: string;
}): Buffer {
  if (file?.buffer?.length) return file.buffer;
  if (file?.path) return fs.readFileSync(file.path);
  throw new Error('File upload không có nội dung (buffer và path đều rỗng)');
}

/**
 * Multer/busboy đọc header `filename` của request multipart dạng latin1, nên
 * tên file tiếng Việt gửi UTF-8 bị vỡ thành mojibake
 * ("DSKH KDS_CHÍNH PHá»¤_KEY NON.xlsx" thay vì "...CHÍNH PHỤ...") và lưu sai
 * như thế vào DB. Chuyển ngược byte về UTF-8 khi chuỗi chỉ chứa ký tự latin1
 * và giải mã không sinh ký tự lỗi; các trường hợp còn lại (tên ASCII, hoặc
 * chuỗi latin1 thật không phải UTF-8) giữ nguyên.
 */
export function decodeUploadedFileName(rawName: string): string {
  if (!rawName || !/[\u0080-\u00ff]/.test(rawName)) return rawName;
  const decoded = Buffer.from(rawName, 'latin1').toString('utf8');
  // Chuỗi không giải mã được UTF-8 hợp lệ → toString sinh U+FFFD → giữ nguyên
  return decoded.includes('\ufffd') ? rawName : decoded;
}
