# Axeon Launcher v1.4.2 (Avasan Project)

## สิ่งที่เพิ่มใน v1.4.2
- **เข้าเกมเร็วขึ้น & ลื่นขึ้นในเกม:** เพิ่มชุด G1GC JVM Flags, แคชเช็กมอด (Sync Cache), ข้ามการเช็ก Assets ซ้ำ และย่อรันเชอร์อัตโนมัติขณะเล่นเกม
- **เปลี่ยนชื่อหน้าต่างเกมและแท็บเป็น `Avasan Project`** อัตโนมัติเมื่อเปิดเกม
- **Discord Rich Presence:** แสดงสถานะกำลังเล่น พร้อมโลโก้ AVASAN, หัวตัวละครผู้เล่น, เวลานับถอยหลัง และปุ่มกดเข้า Discord

## วิธีเปิดใช้งาน Discord Rich Presence
1. เข้า https://discord.com/developers/applications กด **New Application** ตั้งชื่อว่า `Axeon Launcher`
2. คัดลอก **Application ID** มาใส่ในช่อง `"clientId"` ในไฟล์ `launcher.config.json`
3. ใส่ลิงก์เชิญ Discord เซิร์ฟเวอร์ในช่อง `"buttonUrl"` ในไฟล์ `launcher.config.json`
4. อัปโหลดขึ้น GitHub แล้วกด **Actions -> Run workflow** เพื่อปล่อยอัปเดตอัตโนมัติให้ผู้เล่นทุกคน
