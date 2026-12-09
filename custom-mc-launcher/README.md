# Rift Minecraft Launcher v1.2.1 (Auto-Join + Cloud .exe Build)

## วิธีสร้างไฟล์ `.exe` อัตโนมัติบน GitHub Actions (ไม่ต้องลงโปรแกรมบิลด์ในเครื่อง)

1. แก้ไข `launcher.config.json` ใส่ชื่อเซิร์ฟเวอร์, `serverIp`, `minecraftVersion`, `modLoader`, และ `manifestUrl` (เปิด `autoJoinServer: true` ไว้แล้ว)
2. สร้าง Repository ใหม่บน GitHub (เลือก Public เพื่อให้โหลดอัปเดตอัตโนมัติได้ฟรี)
3. อัปโหลดไฟล์ทั้งหมดในโฟลเดอร์นี้ขึ้น GitHub (รวมโฟลเดอร์ `.github/workflows/build-win.yml`)
4. ไปที่แท็บ **Actions** บน GitHub → เลือก **Build Windows Launcher (.exe)** → กด **Run workflow**
5. รอประมาณ 2 นาที แล้วไปโหลดไฟล์ `.exe` ที่หน้า **Releases** (ติดตั้งแล้วจะได้ไอคอนหน้า Desktop เปิดโดยไม่มี CMD และอัปเดตตัวเองอัตโนมัติทุกครั้งที่มีเวอร์ชันใหม่)
