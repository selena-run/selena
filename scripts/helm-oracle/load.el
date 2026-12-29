;;; load.el --- 加载 helm 全家,再套上 Spacemacs helm 层里影响行为的那几条设置。-*- lexical-binding: t -*-
;; HELM_ELPA = elpa 目录。不读用户的 init:这里写的每一条都标了出处,差异才说得清。
(setq native-comp-enable-subr-trampolines nil native-comp-jit-compilation nil
      load-prefer-newer t inhibit-startup-screen t ring-bell-function #'ignore
      make-backup-files nil auto-save-default nil create-lockfiles nil)
(let ((elpa (or (getenv "HELM_ELPA") (error "HELM_ELPA not set"))))
  (dolist (p '("helm-[0-9]" "helm-core-" "helm-swoop-" "helm-ag-" "helm-projectile-" "projectile-[0-9.]+$"
               "async-" "wfnames-" "popup-"))
    (let ((d (car (last (seq-filter #'file-directory-p (directory-files elpa t (concat "^" p)))))))
      (when d (add-to-list 'load-path d)))))
(defvar helm-use-fuzzy 'always) ; Spacemacs helm 层默认
(require 'helm) (require 'helm-mode) (require 'helm-files) (require 'helm-buffers) (require 'helm-for-files)
(require 'helm-command) (require 'helm-swoop) (require 'helm-ag) (require 'projectile) (require 'helm-projectile)
;; layers/+spacemacs/spacemacs-completion/packages.el
(setq helm-split-window-inside-p t helm-always-two-windows t
      helm-echo-input-in-header-line t helm-display-header-line t
      helm-completion-style 'helm-fuzzy)
(define-key helm-map (kbd "<tab>") 'helm-execute-persistent-action)
(define-key helm-map (kbd "TAB") 'helm-execute-persistent-action)
(define-key helm-map (kbd "C-z") 'helm-select-action)
(define-key helm-find-files-map (kbd "S-<tab>") 'helm-find-files-up-one-level)
(define-key helm-find-files-map (kbd "<backtab>") 'helm-find-files-up-one-level)
(define-key helm-find-files-map (kbd "S-TAB") 'helm-find-files-up-one-level)
;; spacemacs//helm-hjkl-navigation,'emacs 编辑风格那一支(用户的 .spacemacs:306)
(define-key helm-map (kbd "C-j") 'helm-execute-persistent-action)
(define-key helm-map (kbd "C-k") 'helm-delete-minibuffer-contents)
(define-key helm-map (kbd "C-h") nil)
(define-key helm-map (kbd "C-l") 'helm-recenter-top-bottom-other-window)
;; layers/+completion/helm/packages.el
(setq helm-move-to-line-cycle-in-source nil helm-ff-allow-non-existing-file-at-point t
      history-delete-duplicates t helm-ag-use-grep-ignore-list t
      helm-swoop-split-with-multiple-windows t helm-swoop-split-direction 'split-window-vertically)
(define-key helm-map (kbd "C-<tab>") 'helm-follow-action-forward)
(define-key helm-map (kbd "C-<iso-lefttab>") 'helm-follow-action-backward)
(define-key helm-find-files-map (kbd "S-<return>") 'helm-ff-run-switch-other-window)
(define-key helm-buffer-map (kbd "S-<return>") 'helm-buffer-switch-other-window)
