/* Firebase Authentication: el servidor y members/{uid} autorizan, nunca el navegador. */
(function (root) {
    'use strict';
    const get = id => root.document?.getElementById(id);
    const emailOf = value => String(value || '').trim().toLowerCase();
    // Sin roles de técnicos en esta fase: las reglas owner-only deben desplegarse primero.
    const memberIsOwner = (data, email) => data?.enabled === true && data.role === 'owner' &&
        data.email === emailOf(email) && Boolean(emailOf(email));
    function errorMessage(error) {
        switch (error?.code) {
            case 'auth/network-request-failed': return 'No se pudo conectar. Revisá tu conexión e intentá de nuevo.';
            case 'auth/too-many-requests': return 'Demasiados intentos. Esperá unos minutos antes de reintentar.';
            case 'auth/operation-not-allowed': return 'El acceso individual todavía no está habilitado.';
            default: return 'No se pudo iniciar sesión. Revisá las credenciales o consultá al administrador.';
        }
    }
    const auth = {
        currentUser: null, generation: 0, busy: false, signingOut: false, opened: false, purged: false,
        init() {
            this.lockPage();
            try { root.localStorage?.removeItem('palometas_session'); } catch { /* Sólo se elimina la sesión antigua; jamás se lee. */ }
            const toggleBtn = get('mobile-toggle'), sidebar = get('sidebar'), overlay = get('sidebar-overlay');
            if (toggleBtn && sidebar && overlay) {
                const toggleMenu = () => { sidebar.classList.toggle('active'); overlay.classList.toggle('active'); };
                toggleBtn.addEventListener('click', toggleMenu); overlay.addEventListener('click', toggleMenu);
                root.document.querySelectorAll('.nav-links li').forEach(li => li.addEventListener('click', () => {
                    if (root.innerWidth <= 768) { sidebar.classList.remove('active'); overlay.classList.remove('active'); }
                }));
            }
            get('login-form')?.addEventListener('submit', event => {
                event.preventDefault();
                const input = get('login-password'), password = input.value;
                input.value = '';
                this.login(get('login-email').value, password);
            });
            get('login-reset')?.addEventListener('click', () => this.resetPassword());
            get('login-verify-send')?.addEventListener('click', () => this.sendVerification());
            get('login-verify-refresh')?.addEventListener('click', () => this.checkSession(root.authFirebase?.currentUser));
            get('login-switch-account')?.addEventListener('click', () => this.logout());
            if (!root.authFirebase || !root.db) { this.status('No se pudo iniciar Firebase. Recargá la página.', true); return; }
            root.authFirebase.onAuthStateChanged(user => {
                if (!this.signingOut) this.checkSession(user);
            }, () => { this.lockPage(); this.status('No se pudo comprobar la sesión. Recargá la página.', true); });
        },
        status(message, error = false) {
            const box = get('login-status'); if (!box) return;
            box.textContent = message || ''; box.dataset.error = String(error);
        },
        purgePrivateData() {
            if (!this.opened || this.purged) return;
            this.purged = true;
            root.boardsManager?.purgePrivate?.();
            if (root.playersManager) { root.playersManager.players = []; root.playersManager.allPlayers = []; }
            if (root.matchesManager) root.matchesManager.matches = [];
            if (root.libraryManager) { root.libraryManager.exercises = []; root.libraryManager.releasePreview?.(); }
            if (root.trainingsManager) {
                root.trainingsManager.stopWarmup?.(); root.trainingsManager.selectedIds = [];
                root.trainingsManager.keeperId = null; root.trainingsManager.draftIds = new Set(); root.trainingsManager.rosterSignature = '';
            }
            // Borrar los nodos que pudieron mostrar fichas, históricos o formularios.
            for (const el of [root.document?.querySelector('main'), get('sidebar'), get('board-print-page'), ...(root.document?.querySelectorAll('dialog') || [])]) el?.replaceChildren?.();
        },
        lockPage() {
            this.purgePrivateData();
            this.currentUser = null;
            const overlay = get('login-overlay'); if (overlay) { overlay.style.display = ''; overlay.classList.add('active'); }
            for (const el of [get('sidebar'), get('mobile-toggle'), root.document?.querySelector('main')]) if (el) el.inert = true;
            const configNav = get('nav-config'); if (configNav) configNav.style.display = 'none';
            root.document?.querySelectorAll('dialog[open]').forEach(dialog => dialog.close());
        },
        verificationControls(show, allowSwitch = show) {
            for (const id of ['login-verify-send','login-verify-refresh']) if (get(id)) get(id).hidden = !show;
            if (get('login-switch-account')) get('login-switch-account').hidden = !allowSwitch;
        },
        async checkSession(user) {
            const generation = ++this.generation;
            this.lockPage(); this.verificationControls(false, Boolean(user));
            if (!user) { this.status('Ingresá con tu cuenta individual.'); return false; }
            this.status('Comprobando identidad y permisos…');
            try {
                // Releer el correo verificado y los claims desde Firebase, no confiar en caché.
                await user.reload();
                const live = root.authFirebase.currentUser;
                if (generation !== this.generation || !live || live.uid !== user.uid) return false;
                if (!live.emailVerified) {
                    this.verificationControls(true);
                    this.status('Verificá el correo de tu cuenta y después tocá Ya verifiqué mi correo.', true);
                    return false;
                }
                const token = await live.getIdTokenResult(true);
                if (generation !== this.generation || root.authFirebase.currentUser?.uid !== live.uid) return false;
                if (token.claims?.email_verified !== true || emailOf(token.claims?.email) !== emailOf(live.email)) {
                    this.verificationControls(true);
                    this.status('La verificación del correo todavía no está confirmada. Revisala y volvé a intentar.', true);
                    return false;
                }
                // Sólo lectura del documento propio, desde servidor: sin offline/caché para la autorización.
                const snap = await root.db.collection('members').doc(live.uid).get({ source: 'server' });
                if (generation !== this.generation || root.authFirebase.currentUser?.uid !== live.uid) return false;
                if (!snap.exists || !memberIsOwner(snap.data(), live.email)) {
                    this.status('La cuenta todavía no está habilitada como propietaria. Consultá al administrador.', true);
                    return false;
                }
                this.currentUser = { uid: live.uid, email: emailOf(live.email), name: 'Director Técnico', isOwner: true, role: 'owner' };
                this.onLoginSuccess();
                return true;
            } catch {
                if (generation !== this.generation) return false;
                this.lockPage(); this.verificationControls(false, true);
                this.status('No se pudieron verificar los permisos. No se cargaron datos. Revisá tu conexión o permisos.', true);
                return false;
            }
        },
        async login(email, password) {
            if (this.busy || this.signingOut || !root.authFirebase) return;
            this.busy = true; this.status('Iniciando sesión…');
            const button = get('login-submit'); if (button) button.disabled = true;
            try {
                // Firebase gestiona la credencial y la sesión. El usuario ingresa su contraseña personalmente.
                await root.authFirebase.signInWithEmailAndPassword(emailOf(email), password);
                // El observer de Auth comprueba los permisos; no se abre aquí la aplicación.
            } catch (error) { this.lockPage(); this.status(errorMessage(error), true); }
            finally { this.busy = false; if (button) button.disabled = false; }
        },
        async sendVerification() {
            const user = root.authFirebase?.currentUser; if (!user || this.busy) return;
            this.busy = true;
            const button = get('login-verify-send'); if (button) button.disabled = true;
            try { await user.sendEmailVerification(); this.status('Enlace de verificación solicitado. Revisá tu correo.'); }
            catch (error) { this.status(errorMessage(error), true); }
            finally { this.busy = false; if (button) button.disabled = false; }
        },
        async resetPassword() {
            if (this.busy || !root.authFirebase) return;
            const email = emailOf(get('login-email')?.value);
            if (!email || !email.includes('@')) { this.status('Ingresá tu correo para solicitar el restablecimiento.', true); return; }
            this.busy = true;
            const button = get('login-reset'); if (button) button.disabled = true;
            try { await root.authFirebase.sendPasswordResetEmail(email); this.status('Si la cuenta está registrada, recibirás las instrucciones de restablecimiento.'); }
            catch (error) { this.status(errorMessage(error), true); }
            finally { this.busy = false; if (button) button.disabled = false; }
        },
        async logout() {
            if (!root.authFirebase || this.signingOut) return;
            this.signingOut = true; ++this.generation; this.lockPage(); this.verificationControls(false);
            this.status('Cerrando sesión…');
            try { await root.authFirebase.signOut(); root.location.reload(); }
            catch { this.status('No se pudo cerrar la sesión. Reintentá antes de dejar el equipo.', true); this.verificationControls(false, true); }
            finally { this.signingOut = false; }
        },
        onLoginSuccess() {
            if (!this.currentUser?.isOwner) return;
            if (this.purged) { root.location.reload(); return; }
            this.opened = true;
            const overlay = get('login-overlay'); if (overlay) { overlay.classList.remove('active'); overlay.style.display = 'none'; }
            for (const el of [get('sidebar'), get('mobile-toggle'), root.document?.querySelector('main')]) if (el) el.inert = false;
            const configNav = get('nav-config'); if (configNav) configNav.style.display = 'flex';
            const account = get('owner-account'); if (account) account.textContent = this.currentUser.email;
            this.status('');
            root.playersManager?.loadPlayers();
        }
    };
    root.auth = auth;
    if (typeof module !== 'undefined' && module.exports) module.exports = { memberIsOwner, emailOf, auth };
    if (root.document) root.addEventListener('DOMContentLoaded', () => auth.init());
})(typeof window !== 'undefined' ? window : globalThis);
