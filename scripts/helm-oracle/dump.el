;;; dump.el --- 键位表 + 动作表 + 影响行为的变量 → JSON。-*- lexical-binding: t -*-
(load (expand-file-name "load.el" (file-name-directory load-file-name)) nil t)
(require 'json)
(defun o-keys (map)
  (let (r)
    (cl-labels ((walk (m pre)
                  (map-keymap
                   (lambda (ev def)
                     (let ((k (vconcat pre (vector ev))))
                       (cond ((keymapp def) (walk (if (symbolp def) (indirect-function def) def) k))
                             ((consp ev) nil)
                             (t (push (cons (key-description k)
                                            (cond ((symbolp def) (symbol-name def)) ((stringp def) def)
                                                  ((eq (car-safe def) 'menu-item) (format "menu-item:%s" (nth 2 def)))
                                                  (t "<lambda>")))
                                      r)))))
                   m)))
      ;; 只收这张表自己的,父表另列
      (let ((m (copy-keymap map))) (set-keymap-parent m nil) (walk m [])))
    (sort (cl-remove-if (lambda (c) (member (cdr c) '("nil" "undefined"))) r) (lambda (a b) (string< (car a) (car b))))))
(defun o-actions (a)
  (cond ((symbolp a) (if (boundp a) (o-actions (symbol-value a)) (list (symbol-name a))))
        ((functionp a) (list "<fn>"))
        (t (mapcar (lambda (x) (if (consp x) (substring-no-properties (car x)) (format "%s" x))) a))))
(let ((out
       `((versions . ((emacs . ,emacs-version)
                      (helm . ,(file-name-nondirectory (directory-file-name (file-name-directory (locate-library "helm-files")))))
                      (swoop . ,(file-name-nondirectory (directory-file-name (file-name-directory (locate-library "helm-swoop")))))
                      (ag . ,(file-name-nondirectory (directory-file-name (file-name-directory (locate-library "helm-ag")))))))
         (keys . ,(mapcar (lambda (m) (cons m (o-keys (symbol-value m))))
                          (cl-remove-if-not #'boundp
                            '(helm-map helm-find-files-map helm-M-x-map helm-buffer-map helm-generic-files-map
                              helm-swoop-map helm-ag-map helm-do-ag-map helm-projectile-find-file-map))))
         (parents . ,(mapcar (lambda (m) (cons m (let ((p (keymap-parent (symbol-value m))))
                                                    (cond ((eq p helm-map) "helm-map") ((null p) "") (t "other")))))
                             '(helm-find-files-map helm-M-x-map helm-buffer-map helm-generic-files-map helm-swoop-map helm-ag-map helm-do-ag-map)))
         (actions . ((find-files . ,(o-actions 'helm-find-files-actions))
                     (buffers . ,(o-actions 'helm-type-buffer-actions))
                     (files . ,(o-actions 'helm-type-file-actions))
                     (M-x . ,(o-actions 'helm-type-command-actions))
                     (ag . ,(o-actions 'helm-ag--actions))
                     (projectile . ,(o-actions 'helm-projectile-file-actions))))
         (vars . ,(mapcar (lambda (v) (cons v (format "%S" (and (boundp v) (symbol-value v)))))
                    '(helm-mini-default-sources helm-candidate-number-limit helm-M-x-always-save-history
                      helm-M-x-show-short-doc helm-ff-auto-update-initial-value helm-buffers-fuzzy-matching
                      helm-recentf-fuzzy-match helm-swoop-pre-input-function helm-swoop-use-line-number-face
                      helm-swoop-speed-or-color helm-swoop-use-fuzzy-match helm-ag-insert-at-point
                      helm-ag-fuzzy-match helm-input-idle-delay helm-display-buffer-default-height
                      helm-buffer-max-length helm-buffer-details-flag helm-candidate-separator
                      helm-ff-skip-boring-files helm-ff-fuzzy-matching helm-follow-mode-persistent))))))
  (with-temp-file (getenv "HELM_DUMP") (let ((json-encoding-pretty-print t)) (insert (json-encode out) "\n"))))
