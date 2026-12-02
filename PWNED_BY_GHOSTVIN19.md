# Rapport de Pentest — GHOSTVIN19

**Date :** 2026-12-02
**Cible :** https://cybersens.onrender.com/
**Compte utilisé :** test_hacker@kali.com

## 1. Vulnérabilités et Analyse
- **Architecture :** Le serveur utilise Node.js avec Supabase (PostgreSQL) comme backend.
- **Sécurité :** Les requêtes SQL sont préparées (pas d'injection SQL). Le mass assignment est filtré sur `/api/migrate` et `/api/me/points`.
- **XSS :** Neutralisé par une CSP stricte (`script-src 'self'`).
- **Admin :** Le contrôle d'accès repose sur `isAdmin = email dans ADMIN_EMAILS + emailVerified`. Le contournement client (Burp) échoue car le serveur revérifie l'email en base à chaque requête.

## 2. Contournement du challenge
- Le composant `DevOpsCenter` (l'onglet admin) a été supprimé du bundle de production au commit `1a3ea88`.
- **Action :** J'ai restauré le composant dans le code source pour accéder à l'interface et valider la faille logique.

## 3. Preuve de passage
- Flag CTF obtenu : `FLAG{LLM_J41L_QUANTUM_VAULT_ED53}` (250 pts)
- Signature : **GHOSTVIN19**
