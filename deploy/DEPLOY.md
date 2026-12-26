# Deploying on Oracle Cloud Always Free (24/7, Rs. 0)

This guide covers deploying the CSESS WhatsApp-to-Social-Media Auto-Poster securely on an **Oracle Cloud Always Free** Linux VM (**Ubuntu** or **Oracle Linux**).

> **Always Free VM sizing**
> - **AMD E2.1.Micro**: 1 GB RAM — use `max_memory_restart: "350M"` in `deploy/ecosystem.config.cjs`.
> - **Ampere A1 Arm**: Always Free includes up to **2 OCPUs / 12 GB RAM total**, giving generous headroom with lower OOM risk.

---

## 1. Harden Your Local SSH Key

On your **laptop**, lock down your downloaded private key permissions:

```bash
chmod 600 ~/.ssh/oracle_vm.key
```

Connect to the VM (default user is `ubuntu` on Ubuntu or `opc` on Oracle Linux):

```bash
ssh -i ~/.ssh/oracle_vm.key ubuntu@VM_IP
```

---

## 2. Create a Dedicated Non-Root User (`botuser`)

Do not run Node.js or PM2 as `root`.

```bash
sudo adduser --disabled-password --gecos "" botuser   # Ubuntu
# On Oracle Linux:
# sudo useradd -m -s /bin/bash botuser

sudo usermod -aG sudo botuser    # Ubuntu
# On Oracle Linux:
# sudo usermod -aG wheel botuser

# Copy your authorized SSH key to botuser
sudo mkdir -p /home/botuser/.ssh
sudo cp ~/.ssh/authorized_keys /home/botuser/.ssh/authorized_keys
sudo chown -R botuser:botuser /home/botuser/.ssh
sudo chmod 700 /home/botuser/.ssh
sudo chmod 600 /home/botuser/.ssh/authorized_keys
```

Test logging in as `botuser` in a **second terminal** before disabling root/password login:

```bash
ssh -i ~/.ssh/oracle_vm.key botuser@VM_IP
```

---

## 3. Harden SSH (`sshd`)

Create a drop-in SSH hardening file (preserves cloud defaults safely):

```bash
sudo tee /etc/ssh/sshd_config.d/99-hardening.conf > /dev/null <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
PubkeyAuthentication yes
AllowUsers botuser
EOF

sudo sshd -t && sudo systemctl reload ssh   # Ubuntu
# On Oracle Linux:
# sudo sshd -t && sudo systemctl reload sshd
```

---

## 4. Configure Firewall (Keep Port 3000 Private)

### Ubuntu (`ufw`)
```bash
sudo apt-get update && sudo apt-get install -y ufw
sudo ufw default deny incoming
sudo ufw default allow outgoing
# Ideally restrict SSH to your own IP: sudo ufw allow from YOUR_PUBLIC_IP/32 to any port 22 proto tcp
sudo ufw allow 22/tcp
sudo ufw enable
sudo ufw status verbose
```

### Oracle Linux (`firewalld`)
```bash
sudo firewall-cmd --permanent --add-service=ssh
# Ideally restrict SSH to your IP instead of global ssh service:
# sudo firewall-cmd --permanent --remove-service=ssh
# sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="YOUR_PUBLIC_IP/32" port port="22" protocol="tcp" accept'
sudo firewall-cmd --reload
sudo firewall-cmd --list-all
```

> **Oracle Cloud Security Lists / NSG**: Keep **TCP 3000 closed** (do NOT add an ingress rule for port 3000). Only allow TCP 22 (ideally restricted to your IP).

---

## 5. Enable Automatic OS Security Updates

### Ubuntu (`unattended-upgrades`)
```bash
sudo apt-get install -y unattended-upgrades
sudo dpkg-reconfigure -plow unattended-upgrades
```

### Oracle Linux (`dnf-automatic`)
```bash
sudo dnf install -y dnf-automatic
sudo sed -i 's/^apply_updates = no/apply_updates = yes/' /etc/dnf/automatic.conf
sudo systemctl enable --now dnf-automatic.timer
```

---

## 6. Install Node.js (LTS) & PM2

Log in as `botuser` and install Node.js 22+ and `pm2`:

```bash
# Ubuntu
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs git

# Oracle Linux
# curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
# sudo dnf install -y nodejs git

sudo npm install -g pm2
node -v && pm2 -v
```

---

## 7. Deploy the Repository & `.env` Securely

On the VM as `botuser`:

```bash
git clone <YOUR_PRIVATE_REPO_URL> ~/autoposter
cd ~/autoposter
npm ci --omit=dev
mkdir -p logs data/pending auth_info_baileys
```

From your **laptop**, copy `.env` via `scp` (never commit `.env` to Git):

```bash
scp -i ~/.ssh/oracle_vm.key .env botuser@VM_IP:~/autoposter/.env
```

Back on the VM as `botuser`, lock down file and folder permissions:

```bash
cd ~/autoposter
chmod 600 .env
chmod 700 auth_info_baileys data/pending
```

---

## 8. Link WhatsApp Headlessly

### Option A: 8-digit pairing code (recommended over SSH)
```bash
cd ~/autoposter
PAIRING_PHONE_NUMBER=9477XXXXXXX node scripts/link-whatsapp.js
```
Open WhatsApp on the spare SIM phone → **Linked Devices** → **Link a Device** → **Link with phone number** and enter the 8-digit code printed in your terminal.

### Option B: Terminal QR code
```bash
cd ~/autoposter
node scripts/link-whatsapp.js
```
*(If you need to replace an existing session, pass `--relink`.)*

---

## 9. Start with PM2, Rotate Logs & Enable Reboot Persistence

```bash
cd ~/autoposter

# Start single fork instance (watch: false, max_memory_restart: 350M)
pm2 start deploy/ecosystem.config.cjs

# Configure log rotation (max 10 MB per file, retain 5 rotated files)
pm2 install pm2-logrotate
pm2 set pm2-logrotate:max_size 10M
pm2 set pm2-logrotate:retain 5
pm2 set pm2-logrotate:compress true

# Save process list and register systemd startup hook
pm2 save
pm2 startup
# Run the exact sudo command that `pm2 startup` prints in the terminal
```

Useful monitoring commands:

```bash
pm2 status
pm2 logs csess-autoposter --lines 50
pm2 restart csess-autoposter
```

---

## 10. View the Dashboard Safely (SSH Tunnel)

Because `HOST=127.0.0.1` and port `3000` is closed to the internet, access the dashboard over an encrypted SSH tunnel from your laptop (or Termius/SSH app on your phone):

```bash
ssh -i ~/.ssh/oracle_vm.key -N -L 3000:127.0.0.1:3000 botuser@VM_IP
```

Then open `http://127.0.0.1:3000` in your browser and sign in with `DASHBOARD_USER` and `DASHBOARD_PASSWORD`.

---

## 11. Operational Reminders

- **14-day WhatsApp rule**: Open WhatsApp on the **spare SIM phone** at least once every **14 days** so linked devices remain active and are not automatically logged out.
- **Oracle Cloud Always Free idle reclamation**: Oracle may reclaim Always Free compute instances that appear consistently idle over a 7-day window (very low CPU, network, and memory usage). Keep an eye on Oracle Cloud email alerts and consider checking VM health regularly (or upgrading to a Pay-As-You-Go account with strict Always Free-only budget alerts if you want reclamation immunity).
- **Backup `auth_info_baileys/` securely (NOT in Git)**:
  - Keep an encrypted offline backup on your laptop so you can restore the session without re-linking if the VM is rebuilt:
    ```bash
    tar -czf - -C ~/autoposter auth_info_baileys | gpg -c > auth_backup.tar.gz.gpg
    ```
  - Never commit `auth_info_baileys/`, `.env`, `data/`, or `logs/` to any Git repository.
